import { op_list, type Harness } from "../../sdk.ts";
import {
  defineSurface,
  op,
  s,
  SurfaceError,
  type AnyOp,
  type Ops,
} from "../../vendor/surface/index.ts";

// The SDK's ops as one surface definition, the command line's and, later, an MCP server's: every
// op that is not internal (an internal op is one only another machine calls), with its
// description, its input schema and whether it only reads. The thread ops form the group
// `thread` (thread_send is `thread send` on the command line and `thread_send` as a tool); every
// other op keeps its name. Each runs the SDK's `call`, and a refusal becomes the library's error,
// its code the kind and its next action the hint, so every face reports a refusal alike.

export type Caller = Pick<Harness, "call">;

type Listed = ReturnType<typeof op_list>[number];

const THREAD = "thread_";

const served = (client: Caller, listed: Listed): AnyOp =>
  op({
    description: listed.description,
    input: s.json<Readonly<Record<string, unknown>>>(listed.input),
    annotations: { readOnly: listed.access === "read" },
    run: async (input) => {
      const answer = await client.call(listed.name, input);
      if (answer.kind === "ok") return answer;
      const { code, message, next_action, details } = answer.error;
      // The library's error carries a kind, a message and a hint only; the details (a reason, the
      // names or files refused) ride in the message, so the command line and MCP keep them.
      const said =
        details === undefined || Object.keys(details).length === 0
          ? message
          : `${message} details: ${JSON.stringify(details)}`;
      throw new SurfaceError(code, said, next_action);
    },
  });

/** The surface's ops: the thread calls by verb, every other call by its name. */
type HarnessOps = {
  readonly thread: Readonly<Record<string, AnyOp>>;
  readonly calls: Readonly<Record<string, AnyOp>>;
};

export const harnessOps = (client: Caller): HarnessOps => {
  const listed = op_list().filter((each) => !each.internal);
  const named = (inThread: boolean) =>
    Object.fromEntries(
      listed
        .filter((each) => each.name.startsWith(THREAD) === inThread)
        .map((each) => [
          inThread ? each.name.slice(THREAD.length) : each.name,
          served(client, each),
        ]),
    );
  return { thread: named(true), calls: named(false) };
};

// Calls named `<group>_<verb>` form that group the way the thread calls form `thread`:
// `lane send` and `writes handoff` on the command line, `lane_send` and `writes_handoff` as tools.
const GROUPS = ["lane", "writes"] as const;

const grouped = (calls: HarnessOps["calls"]) => {
  const entries = Object.entries(calls);
  const inGroup = (group: string) =>
    Object.fromEntries(
      entries
        .filter(([name]) => name.startsWith(`${group}_`))
        .map(([name, each]) => [name.slice(group.length + 1), each]),
    );
  const rest = Object.fromEntries(
    entries.filter(([name]) => !GROUPS.some((group) => name.startsWith(`${group}_`))),
  );
  return { groups: Object.fromEntries(GROUPS.map((group) => [group, inGroup(group)])), rest };
};

export const harnessSurface = ({ thread, calls }: HarnessOps) => {
  const { groups, rest } = grouped(calls);
  const ops: Ops = { thread, ...groups, ...rest };
  return defineSurface({
    name: "omo-harness",
    // The link version the ops are answered at (`hello` reports it).
    version: "1",
    description: "coding harnesses run as threads, on this machine and on others",
    ops,
  });
};
