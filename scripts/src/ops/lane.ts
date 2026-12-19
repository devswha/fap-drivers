import { join } from "node:path";
import type { Settings } from "../core/env-secrets/env.ts";
import { callerOrigin } from "../core/thread-store/origin.ts";
import type { Json } from "../core/disk/files.ts";
import { Refusal, type Result } from "../core/primitives/result.ts";
import { handoffWrites } from "../core/create/writes.ts";
import { linkTo } from "../link/link.ts";
import { cleanRun, keepEvidence } from "../lane/evidence.ts";
import { issueChallenge, matchChallenge } from "../lane/env.ts";
import { checkEnvOn } from "../lane/env-gate.ts";
import { envState } from "../lane/env-state.ts";
import { specCommit, versionsOf } from "../lane/versions.ts";
import { parseReport } from "../handover/report.ts";
import { laneAccept } from "../lane/accept.ts";
import { fileLedger } from "../lane/ledger.ts";
import { laneReport } from "../lane/report.ts";
import { RULES } from "../lane/rules.ts";
import { laneSend } from "../lane/send.ts";
import { define, type Context } from "./define.ts";
import { inputs } from "./fields.ts";
import { callOp } from "./index.ts";

const ledgerOf = (settings: Settings) =>
  fileLedger(join(settings.stateDir, "lane", "ledger.jsonl"));
const clockOf = (ctx: Context) => ctx.clock?.now ?? Date.now;

const instantOf = (text: string | undefined, ctx: Context): number => {
  if (text === undefined) return clockOf(ctx)();
  const at = Date.parse(text);
  if (Number.isNaN(at)) throw new Refusal("invalid_arguments", "now must be an ISO 8601 time.");
  return at;
};

// A call asked of the machine the client is scoped to (`harness.device(name)`, the faces'
// `device`), as the client asks a far machine's hello.
const askDevice = async (ctx: Context, op: string, json: Json) => {
  const reach = ctx.runtime.reachOf(await ctx.runtime.resolveMachine(ctx.settings, ctx.name));
  const answer: Result<object> = await linkTo(ctx.settings, reach).call(op, json);
  if (answer.kind === "error")
    throw new Refusal(answer.error.code, answer.error.message, answer.error);
  return answer;
};

export function laneOps() {
  const read = {
    access: "read",
    retry: "read",
    mutation: null,
    carries: "neither",
    internal: false,
  } as const;

  const lane_send = define(
    {
      name: "lane_send",
      description:
        "Send another agent a message: the address line and the standing rules are put first for you, and the send is counted.",
      access: "operate",
      retry: "write",
      mutation: null,
      carries: "neither",
      internal: false,
      input: inputs.lane_send,
    },
    async (ctx, params) => {
      const from = params.from ?? (await callerOrigin(ctx.settings, { via: "local" })).by.id;
      const deliver = async (to: string, body: string) =>
        (await callOp(ctx, "thread_send", { thread: to, message: body })).kind === "ok";
      return laneSend(
        { rules: RULES, deliver, ledger: ledgerOf(ctx.settings), now: clockOf(ctx) },
        { ...params, from, reply: params.reply ?? from },
      );
    },
  );

  const lane_accept = define(
    {
      ...read,
      name: "lane_accept",
      description:
        "Decide whether a worker's report is done: exit 0 with nothing run, a failed, stale or expired check, or any status but delivered is not.",
      input: inputs.lane_accept,
    },
    async (ctx, params) => {
      const report = parseReport(params.report);
      if (report === undefined)
        throw new Refusal("invalid_arguments", "report is not a report REPORT_SCHEMA describes.");
      return laneAccept(report, instantOf(params.now, ctx), params.input_hash);
    },
  );

  const lane_report = define(
    {
      ...read,
      name: "lane_report",
      description:
        "Count lane_send calls and how many carried the standing rules, from its ledger.",
      input: inputs.lane_report,
    },
    async (ctx, params) =>
      laneReport({ ledger: ledgerOf(ctx.settings), now: clockOf(ctx) }, params),
  );

  const lane_keep = define(
    {
      name: "lane_keep",
      description:
        "Copy evidence out of a run folder before it is removed; answers each copy's sha256 and writes them as a receipt.",
      access: "operate",
      retry: "write",
      mutation: null,
      carries: "neither",
      internal: false,
      input: inputs.lane_keep,
    },
    async (_ctx, params) => keepEvidence(params.paths, params.dest),
  );

  const lane_clean = define(
    {
      name: "lane_clean",
      description:
        "Remove a run folder only when every file under it is in lane_keep's receipt with an unchanged copy; otherwise refuse no_receipt.",
      access: "operate",
      retry: "write",
      mutation: null,
      carries: "neither",
      internal: false,
      input: inputs.lane_clean,
    },
    async (_ctx, params) => cleanRun(params.dir, params.receipt),
  );

  const internal = { ...read, access: "operate", internal: true } as const;

  const env_challenge = define(
    {
      ...internal,
      name: "env_challenge",
      description:
        "A one-use salt this machine picks for comparing listed environment names; limited per caller and per machine.",
      input: inputs.env_challenge,
    },
    async (ctx, { names, caller }) =>
      issueChallenge(
        { state: ctx.settings.stateDir, env: ctx.settings.env, now: clockOf(ctx)() },
        caller,
        names,
      ),
  );

  const env_state = define(
    {
      ...internal,
      name: "env_state",
      description:
        "A token of this machine's current values for listed names, keyed with a secret that stays here; spends no challenge.",
      input: inputs.env_state,
    },
    async (ctx, { names, caller }) =>
      envState(
        { state: ctx.settings.stateDir, env: ctx.settings.env, now: clockOf(ctx)() },
        caller,
        names,
      ),
  );

  const env_match = define(
    {
      ...internal,
      name: "env_match",
      description:
        "Which names the caller's salted digests match on this machine, under a challenge; spends the challenge.",
      input: inputs.env_match,
    },
    async (ctx, { challenge, digests }) => {
      const theirs = Object.fromEntries(
        Object.entries(digests).map(([name, digest]) => [
          name,
          typeof digest === "string" ? digest : null,
        ]),
      );
      return matchChallenge(
        { state: ctx.settings.stateDir, env: ctx.settings.env, now: clockOf(ctx)() },
        challenge,
        theirs,
      );
    },
  );

  const lane_env_check = define(
    {
      ...read,
      access: "operate",
      name: "lane_env_check",
      description:
        "Compare this caller's values for the names with a machine's own without either value or its digest leaving its machine; refuse env_mismatch naming the names that differ.",
      input: inputs.lane_env_check,
    },
    async (ctx, { names }) => {
      const reach = ctx.runtime.reachOf(await ctx.runtime.resolveMachine(ctx.settings, ctx.name));
      const link = linkTo(ctx.settings, reach);
      return checkEnvOn((op, params) => link.call(op, params), ctx.settings, ctx.name, names);
    },
  );

  const lane_versions = define(
    {
      ...read,
      name: "lane_versions",
      description:
        "The skill commit a machine has installed beside the commit the spec describes; version_skew when they differ.",
      input: inputs.lane_versions,
    },
    async (ctx, { spec_ref }) => {
      if (spec_ref !== undefined && specCommit(spec_ref) === undefined)
        throw new Refusal("invalid_arguments", "spec_ref holds no commit id.", {
          next_action: "Pass a commit id, or the spec line that names one (owner/repo@sha).",
        });
      const hello = await askDevice(ctx, "hello", {});
      const head = Reflect.get(hello, "skill_head");
      return versionsOf(ctx.name, typeof head === "string" ? head : undefined, spec_ref);
    },
  );

  const writes_handoff = define(
    {
      name: "writes_handoff",
      description:
        "Move a resource from the live thread that writes it to another live thread, so the second is its one writer.",
      access: "operate",
      retry: "write",
      mutation: null,
      carries: "neither",
      internal: false,
      input: inputs.writes_handoff,
    },
    async ({ settings }, { resource, to }) => {
      const { by } = await callerOrigin(settings, { via: "local" });
      return handoffWrites(settings.stateDir, resource, to, { id: by.id, machine: by.machine });
    },
  );

  return {
    lane_send,
    lane_accept,
    lane_report,
    lane_keep,
    lane_clean,
    env_state,
    env_challenge,
    env_match,
    lane_env_check,
    lane_versions,
    writes_handoff,
  };
}
