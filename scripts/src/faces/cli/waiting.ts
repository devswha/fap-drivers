import { isRecord } from "../../../sdk.ts";
import { op, s, SurfaceError, type AnyOp, type JsonSchema } from "../../../vendor/surface/index.ts";
import { DEVICE, need } from "./device.ts";
import type { Io } from "./people.ts";
import { awaitTurn, fieldOf, report, textOf, unreachable } from "./turn-wait.ts";

// `thread send` and `thread create` as a person types them: a message or prompt of "-" is read
// from stdin, and --wait reads the thread until the turn the call started has ended
// (turn-wait.ts). Both belong to the command line alone, so the surface's ops, which an MCP
// server serves, keep the call's own schema and these flags are added here.

type Input = Readonly<Record<string, unknown>>;

export type Waits = {
  readonly asJson: boolean;
  readonly io: Io;
  readonly setExitCode: (code: number) => void;
};

// A wait reads through the surface's own read op, so a refused read is reported like any call.
type Waiting = Waits & { readonly read: AnyOp };

type Target =
  | { readonly kind: "turn"; readonly thread: Input; readonly turn_id: string | undefined }
  | { readonly kind: "failed"; readonly reason: string; readonly answer: unknown };

type Verb = {
  /** The field "-" fills from stdin, without which there is no turn to wait for. */
  readonly field: "message" | "prompt";
  readonly target: (input: Input, answer: unknown) => Target;
};

// The machine the call ran on, which its wait reads too.
const machineOf = (input: Input): Input =>
  input[DEVICE] === undefined ? {} : { [DEVICE]: input[DEVICE] };

// A send answers its turn's receipt; a steer no runner settled yet has no turn id, and a steer
// no harness was offered answers `status: "failed"` with the reason.
const SEND: Verb = {
  field: "message",
  target: (input, answer) =>
    textOf(answer, "status") === "failed"
      ? { kind: "failed", reason: textOf(answer, "reason") ?? "", answer }
      : {
          kind: "turn",
          thread: {
            thread: input["thread"],
            ...(input["all_scope"] === undefined ? {} : { all_scope: input["all_scope"] }),
            ...machineOf(input),
          },
          turn_id: textOf(answer, "turn_id"),
        },
};

const CREATE: Verb = {
  field: "prompt",
  target: (input, answer) => ({
    kind: "turn",
    thread: { thread: textOf(fieldOf(answer, "thread"), "thread"), ...machineOf(input) },
    turn_id: textOf(fieldOf(answer, "prompt"), "turn_id"),
  }),
};

const WAIT_FLAGS = {
  wait: {
    type: "boolean",
    description:
      "Wait for this turn to end and print its response (--json: the whole read). Exit 0 if it succeeded; 1 if it did not, the call was refused, its steer failed, or a turn sent after it hides its outcome (read the thread); 2 if --wait-ms ran out first.",
  },
  wait_ms: {
    type: "integer",
    description: "With --wait, stop waiting after this many milliseconds. Default: no limit.",
  },
} as const;

const STDIN = "-";

const usage = (message: string): SurfaceError =>
  new SurfaceError("usage", message, "see cli.ts thread <verb> --help");

const withWait = (schema: JsonSchema, field: Verb["field"]): JsonSchema => {
  const declared = fieldOf(schema, "properties");
  const properties = isRecord(declared) ? declared : {};
  const taken = Object.keys(WAIT_FLAGS).filter((name) => name in properties);
  if (taken.length > 0) throw new TypeError(`The call already takes ${taken.join(", ")}.`);
  const given = properties[field];
  const described = isRecord(given)
    ? { ...given, description: `${textOf(given, "description") ?? ""} "-" reads it from stdin.` }
    : given;
  return { ...schema, properties: { ...properties, [field]: described, ...WAIT_FLAGS } };
};

const budgetOf = (wait: unknown, wait_ms: unknown): number | undefined => {
  if (wait !== true) {
    if (wait_ms === undefined) return undefined;
    throw usage("--wait-ms needs --wait");
  }
  if (wait_ms === undefined) return Number.POSITIVE_INFINITY;
  if (typeof wait_ms === "number" && wait_ms >= 1) return wait_ms;
  throw usage("--wait-ms takes a number of milliseconds from 1");
};

const waitFor = async (target: Target, budget: number, waits: Waiting) => {
  switch (target.kind) {
    case "failed":
      if (waits.asJson) waits.io.out(JSON.stringify(target.answer, null, 2));
      waits.io.err(`steer failed: ${target.reason}`);
      return 1;
    case "turn": {
      const ask = (wait_ms: number) => waits.read.invoke({ ...target.thread, wait_ms });
      return report(await awaitTurn(ask, target.turn_id, budget), waits.asJson, waits.io);
    }
    default:
      return unreachable(target);
  }
};

const waitable = (call: AnyOp, verb: Verb, waits: Waiting): AnyOp =>
  op({
    description: call.description,
    input: s.json<Input>(withWait(call.input.json, verb.field)),
    ...(call.annotations === undefined ? {} : { annotations: call.annotations }),
    run: async ({ wait, wait_ms, ...given }) => {
      const budget = budgetOf(wait, wait_ms);
      if (budget !== undefined && given[verb.field] === undefined)
        throw usage(`--wait needs --${verb.field}: without it no turn starts`);
      const input =
        given[verb.field] === STDIN
          ? { ...given, [verb.field]: await new Response(waits.io.stdin()).text() }
          : given;
      const answer = await call.invoke(input);
      if (budget === undefined) return answer;
      waits.setExitCode(await waitFor(verb.target(input, answer), budget, waits));
      return undefined;
    },
  });

export const withWaits = (
  group: Readonly<Record<string, AnyOp>>,
  waits: Waits,
): Readonly<Record<string, AnyOp>> => {
  const reading = { ...waits, read: need(group, "read") };
  return {
    ...group,
    send: waitable(need(group, "send"), SEND, reading),
    create: waitable(need(group, "create"), CREATE, reading),
  };
};
