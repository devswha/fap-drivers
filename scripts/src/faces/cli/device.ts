import { connect, isRecord, type Harness } from "../../../sdk.ts";
import { op, s, type AnyOp, type JsonSchema } from "../../../vendor/surface/index.ts";
import { harnessOps } from "../surface.ts";

// The machine a call runs on, as a person or an MCP client names it: `--device <name>` on the
// command line, `device` in a tool's arguments. It is an option of the faces and no field of any
// call: declared beside the call's own fields and taken off before the call parses its input, it
// runs the call on that machine's client, `client.device(name)`, as an SDK caller does. A thread
// named `<machine>/<thread>` reaches its machine without it, as it always has.

type Ops = ReturnType<typeof harnessOps>;
type Group = Ops["thread"];

export const DEVICE = "device";

const SAID =
  "The machine to run the call on, a name devices lists (local is this one). Default: this machine; a thread named <machine>/<thread> reaches its machine without it.";

/** The option's line in the help of a command that is not a call of the surface. */
export const DEVICE_HELP = `  ${"--device <name>".padEnd(36)} ${SAID}`;

export const need = (group: Group, name: string): AnyOp => {
  const found = group[name];
  if (found === undefined) throw new TypeError(`The surface has no ${name}.`);
  return found;
};

const withDevice = (schema: JsonSchema): JsonSchema => {
  const declared = schema["properties"];
  const properties = isRecord(declared) ? declared : {};
  if (DEVICE in properties) throw new TypeError(`The call already takes ${DEVICE}.`);
  return {
    ...schema,
    properties: { ...properties, [DEVICE]: { type: "string", description: SAID } },
  };
};

const routed = (here: AnyOp, there: (device: string) => AnyOp): AnyOp =>
  op({
    description: here.description,
    input: s.json<Readonly<Record<string, unknown>>>(withDevice(here.input.json)),
    ...(here.annotations === undefined ? {} : { annotations: here.annotations }),
    run: ({ [DEVICE]: device, ...input }) =>
      (typeof device === "string" ? there(device) : here).invoke(input),
  });

const routedIn = (
  group: Group,
  onOneMachine: (name: string) => boolean,
  there: (device: string) => Group,
): Group =>
  Object.fromEntries(
    Object.entries(group).map(([name, here]) => [
      name,
      onOneMachine(name) ? routed(here, (device) => need(there(device), name)) : here,
    ]),
  );

/**
 * The surface's ops (surface.ts) with `device` on each call that runs on one machine: every thread
 * call, and every other call one machine's own client answers (`client.here` has it). devices and
 * fleet answer for every machine at once and take none.
 */
export const deviceOps = (client: Pick<Harness, "call" | "device" | "here">): Ops => {
  const there = (device: string): Ops => harnessOps(client.device(device));
  const { thread, calls } = harnessOps(client);
  return {
    thread: routedIn(
      thread,
      () => true,
      (device) => there(device).thread,
    ),
    calls: routedIn(
      calls,
      (name) => Object.hasOwn(client.here, name),
      (device) => there(device).calls,
    ),
  };
};

type Machine = Pick<Harness, "harnesses" | "models">;

/**
 * The `run` of a command with words of its own that runs on one machine (harnesses, models):
 * `--help` prints `help`, and `--device <name>`, taken out of the words, names the machine, this
 * one without it. The flag with no name after it is a usage error.
 */
export const onMachine =
  (help: string, run: (machine: Machine, words: readonly string[]) => Promise<boolean>) =>
  async (args: readonly string[]): Promise<boolean> => {
    if (args.includes("--help") || args.includes("-h")) {
      console.log(help);
      return true;
    }
    const client = connect();
    const at = args.indexOf("--device");
    if (at === -1) return run(client, args);
    const name = args[at + 1];
    if (name === undefined || name.startsWith("-")) return false;
    return run(
      client.device(name),
      args.filter((_, index) => index !== at && index !== at + 1),
    );
  };
