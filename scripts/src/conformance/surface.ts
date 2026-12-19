import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readRecord, readSession } from "../core/thread-store/store.ts";
import { readEntriesSync } from "../core/events/transcript.ts";
import { APPROVAL_KINDS, approvalNotice, decide } from "../driver-kit/approvals.ts";
import { LEVELS, PRESETS, type Preset } from "../driver-kit/capabilities.ts";
import { hostOf } from "../core/env-secrets/env.ts";
import type { Bench } from "./bench.ts";
import type { Fact } from "./protocol.ts";
import {
  expectOk,
  judge,
  launches,
  notClaimed,
  probe,
  required,
  startThread,
  type Check,
  type Kit,
} from "./clause.ts";

// C16-C19: what a thread's surface promises. A clause whose capability the surface does not
// claim checks that the feature is refused and answers not_claimed, never pass.

const surfaceOf = async (bench: Bench, thread: string): Promise<string | undefined> =>
  (await readRecord(bench.dir(thread)))?.surface;

const runners = (bench: Bench, thread: string): number =>
  readdirSync(bench.dir(thread)).filter((name) => /^runner\.\d+\.json$/.test(name)).length;

const refused = (result: { readonly kind: string; readonly error?: { readonly code: string } }) =>
  result.kind === "error" && result.error?.code === "unsupported";

const forkRefused = async (kit: Kit, bench: Bench, thread: string): Promise<boolean> =>
  refused(
    await bench.client.thread_create({
      ...bench.create,
      harness: kit.driver.id,
      fork_from: thread,
    }),
  );

const steerRefused = async (bench: Bench, thread: string): Promise<boolean> =>
  refused(
    await bench.client.thread_send({
      thread,
      message: probe("pin steer"),
      delivery: "steer",
    }),
  );

const createRefused = async (kit: Kit, bench: Bench, extra: object): Promise<boolean> =>
  refused(await bench.client.thread_create({ ...bench.create, harness: kit.driver.id, ...extra }));

// The feature the surface lacks, asked for anyway: refused, never served by another surface.
const lackedRefusal = async (
  kit: Kit,
  bench: Bench,
  thread: string,
): Promise<[boolean, string]> => {
  const { capabilities } = kit.driver;
  const preset = PRESETS.find((each) => !capabilities.presets.includes(each));
  if (preset !== undefined) {
    return [await createRefused(kit, bench, { permission_preset: preset }), `preset ${preset}`];
  }
  const level = LEVELS.find((each) => !capabilities.reasoning.includes(each));
  if (level !== undefined) {
    return [await createRefused(kit, bench, { reasoning: level }), `reasoning ${level}`];
  }
  if (!capabilities.fork) return [await forkRefused(kit, bench, thread), "fork"];
  if (!capabilities.steer) return [await steerRefused(bench, thread), "steer"];
  return [true, "nothing"];
};

/**
 * The surface each prompt's own runner launched for: the launch recorded by the process that
 * read that prompt, before or after the prompt (its last, when it recorded several). "no launch"
 * when that process recorded none; a launch without a surface ran the driver's legacy surface.
 */
export const launchedFor = (
  facts: readonly Fact[],
  prompts: readonly string[],
  legacy: string,
): string[] =>
  prompts.map((text) => {
    const prompt = facts.find((fact) => fact.kind === "stdin" && fact.text.includes(text));
    if (prompt === undefined) return "no launch";
    const launch = launches(facts).findLast((each) => each.pid === prompt.pid);
    return launch === undefined ? "no launch" : (launch.surface ?? legacy);
  });

export const pin: Check = async (kit) => {
  const bench = kit.bench("pin");
  const one = probe("pin one");
  const two = probe("pin two");
  const thread = await startThread(kit, bench, { prompt: one });
  const first = required(await bench.result(thread, "t0001"), "the first turn");
  const quiet = await bench.idle(thread);
  const created = await surfaceOf(bench, thread);
  expectOk(await bench.client.thread_send({ thread, message: two, delivery: "follow_up" }), "send");
  const second = required(await bench.result(thread, "t0002"), "the second turn");
  await bench.idle(thread);
  const kept = await surfaceOf(bench, thread);
  const [refusedLack, lacked] = await lackedRefusal(kit, bench, thread);
  const expected = kit.surface?.id;
  // What each runner actually ran, as the harness recorded it for its launch: a stored pin that
  // a resumed runner ignores would pass every other check.
  // A launch fact without a surface ran the driver's legacy surface, so every existing fake and
  // external driver keeps passing; a newer surface must name itself.
  const ran = launchedFor(bench.facts(), [one, two], kit.legacy ?? "default");
  return judge(
    [
      [created !== undefined, "thread.json names no surface"],
      [expected === undefined || created === expected, `created on ${created}, not ${expected}`],
      [quiet && runners(bench, thread) >= 2, "the two turns did not run under two runners"],
      [
        ran.every((each) => each === created),
        `the runners ran ${ran.join(", ")}, not ${created} each time`,
      ],
      [kept === created, `the surface moved from ${created} to ${kept}`],
      [first.status === "success" && second.status === "success", "a turn did not succeed"],
      [refusedLack, `a ${lacked} the surface lacks was not refused unsupported`],
    ],
    `${created} across two runners; ${lacked} refused`,
  );
};

const notices = (bench: Bench, thread: string): string[] =>
  readEntriesSync(bench.dir(thread)).flatMap((event) =>
    !("v" in event) && event.kind === "notice" ? [event.text] : [],
  );

type Approved = {
  readonly raised: boolean;
  readonly ended: boolean;
  readonly problems: readonly string[];
};

const approvedUnder = async (kit: Kit, preset: Preset): Promise<Approved> => {
  const bench = kit.bench(`approve-${preset}`, { modes: ["approve"] });
  const thread = await startThread(kit, bench, {
    prompt: probe("approve"),
    permission_preset: preset,
  });
  const result = required(await bench.result(thread, "t0001"), `the ${preset} turn`);
  const answers = bench.facts().flatMap((fact) => (fact.kind === "approval" ? [fact] : []));
  const said = notices(bench, thread);
  const problems = APPROVAL_KINDS.flatMap((kind) => {
    const wanted = decide(preset, kind);
    const answer = answers.find((fact) => fact.request === kind);
    if (answer === undefined) return [`${preset}: no ${kind} request was answered`];
    // A kind the harness cannot allow at all is declined, never faked as allowed.
    const formless = answer.no_allow_form === true && answer.decision === "decline";
    if (answer.decision !== wanted && !formless) {
      return [`${preset}: ${kind} answered ${answer.decision}`];
    }
    const notice = approvalNotice(
      preset,
      kind,
      answer.decision === "allow" ? "allow" : "decline",
      formless,
    );
    return said.includes(notice) ? [] : [`${preset}: no notice "${notice}"`];
  });
  const ended = result.status === "success";
  const failed = ended ? [] : [`${preset}: the turn ended ${result.status}`];
  return { raised: answers.length > 0, ended, problems: [...problems, ...failed] };
};

// Every offered preset runs. Only a harness that asked nothing under any of them, in turns that
// all succeeded, is left unclaimed; a failed turn is a failure whatever was asked.
export const approve: Check = async (kit) => {
  const runs: Approved[] = [];
  for (const preset of kit.driver.capabilities.presets) runs.push(await approvedUnder(kit, preset));
  if (runs.every((run) => !run.raised && run.ended)) {
    return notClaimed("the harness raised no approval request in approve mode");
  }
  const problems = runs.flatMap((run) => run.problems);
  return judge(
    [[problems.length === 0, problems.join("; ")]],
    `every kind answered by the table under ${kit.driver.capabilities.presets.join(", ")}`,
  );
};

export const fork: Check = async (kit) => {
  const bench = kit.bench("fork");
  const source = await startThread(kit, bench, { prompt: probe("fork source") });
  required(await bench.result(source, "t0001"), "the source turn");
  await bench.idle(source);
  if (!kit.driver.capabilities.fork) {
    return (await forkRefused(kit, bench, source))
      ? notClaimed("a fork is refused unsupported")
      : { verdict: "fail", detail: "a fork of a surface without fork was not refused" };
  }
  const before = await readSession(bench.dir(source));
  const copy = await startThread(kit, bench, { fork_from: source });
  const forked = await readSession(bench.dir(copy));
  expectOk(
    await bench.client.thread_send({
      thread: copy,
      message: probe("fork copy"),
      delivery: "follow_up",
    }),
    "send",
  );
  const result = required(await bench.result(copy, "t0001"), "the fork's turn");
  await bench.idle(copy);
  const after = await readSession(bench.dir(source));
  // A fork made at launch stores the source's session marked `fork` at create; its first launch
  // forks that session and names the copy, which is then the fork's own session.
  const atLaunch = forked?.fork === true;
  const own = atLaunch ? await readSession(bench.dir(copy)) : forked;
  const last = launches(bench.facts()).at(-1);
  const carried = [...(last?.argv ?? []), ...(last?.session_env ?? [])];
  const launchedFrom = atLaunch ? before?.id : forked?.id;
  // The harness itself must say it copied the source into the fork's session: a fresh or
  // unrelated session would pass every other check.
  const copied = bench
    .facts()
    .some((fact) => fact.kind === "fork" && fact.source === before?.id && fact.copy === own?.id);
  return judge(
    [
      [forked !== undefined, "the fork stored no session ref at create"],
      [!atLaunch || forked?.id === before?.id, "a fork made at launch names another session"],
      [copied, "the harness recorded no copy of the source's session into the fork's"],
      [own !== undefined && own.id !== before?.id, "the fork reuses the source's session"],
      [own?.fork !== true, "the fork's launch did not name its copy"],
      [result.status === "success", `the fork's turn ended ${result.status}`],
      [
        launchedFrom !== undefined && carried.some((arg) => arg.includes(launchedFrom)),
        "the fork's turn did not continue the forked session",
      ],
      [after?.id === before?.id, "the source's session changed"],
      [(await surfaceOf(bench, copy)) === (await surfaceOf(bench, source)), "moved surface"],
    ],
    `the fork continues ${own?.id ?? "?"}; the source keeps ${before?.id ?? "?"}`,
  );
};

export const account: Check = async (kit) => {
  if (kit.driver.capabilities.account !== true) return notClaimed("the surface reads no sign-in");
  const bench = kit.bench("account");
  await bench.serving;
  // A surface that probes its agent offers the read only when the agent grants it (an ACP agent's
  // auth.status): what harnesses() lists for the surface is what is claimed.
  const listed = expectOk(await bench.client.harnesses({ refresh: true }), "harnesses")
    .harnesses.find((each) => each.id === kit.driver.id)
    ?.surfaces?.find((each) => each.id === (kit.surface?.id ?? ""));
  if (kit.surface?.probe !== undefined && listed?.capabilities.account !== true)
    return notClaimed("the surface's agent does not offer a sign-in read");
  // The named surface's own read is judged, whichever surface harnesses() would list first.
  const { settings } = bench.client;
  const host = hostOf(settings);
  const read = kit.surface?.account;
  const signed =
    read === undefined
      ? expectOk(await bench.client.harnesses({ account: true }), "harnesses").harnesses.find(
          (each) => each.id === kit.driver.id,
        )?.account
      : await read(host, settings.bins[kit.driver.id] ?? kit.surface?.locate(host) ?? "");
  const threads = join(settings.stateDir, "threads");
  const written = existsSync(threads) && readdirSync(threads).length > 0;
  return judge(
    [
      [typeof signed?.signed_in === "boolean", "the sign-in read answered no account"],
      [!written, "reading the sign-in wrote a thread"],
    ],
    `signed_in ${String(signed?.signed_in)} with no turn`,
  );
};
