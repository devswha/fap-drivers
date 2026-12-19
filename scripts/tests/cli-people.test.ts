import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { op_list, type Harness } from "../sdk.ts";
import { FAIL_TEXT, KIT_ENV } from "../src/conformance/protocol.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { awaitTurn, READ_LIMIT_MS, report } from "../src/faces/cli/turn-wait.ts";
import { withWaits } from "../src/faces/cli/waiting.ts";
import { op, s } from "../vendor/surface/index.ts";
import { clientFor, ok, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const CLI = join(import.meta.dir, "..", "cli.ts");

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

const cli = async (args: readonly string[], input = "") => {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    env: testEnv(rig),
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
};

const schemaFlags = (name: string): string[] => {
  const properties = op_list().find((each) => each.name === name)?.input["properties"];
  return Object.keys(typeof properties === "object" && properties !== null ? properties : {}).map(
    (field) => `--${field.replaceAll("_", "-")}`,
  );
};

const helpFlags = (help: string): string[] =>
  help.split("\n").flatMap((line) => /^ {2}(--[a-z-]+) </.exec(line)?.[1] ?? []);

// The flag column of each help line for --json itself, and whether those lines are adjacent.
const jsonLines = (help: string) => {
  const lines = help.split("\n");
  const at = lines.flatMap((line, index) => (/^ {2}--json\s/.test(line) ? [index] : []));
  const [first, second] = at;
  return {
    flags: at.map((index) => lines[index]?.trim().split(/\s{2,}/)[0]),
    adjacent: first !== undefined && second === first + 1,
  };
};

const blankThread = async (): Promise<string> =>
  ok(await client.thread_create({ harness: "echo" })).thread.thread;

test("thread send --help lists a flag for every field of the send schema", async () => {
  const flags = schemaFlags("thread_send");

  const { stdout, code } = await cli(["thread", "send", "--help"]);

  expect(code).toBe(0);
  expect(flags).toContain("--message");
  expect(helpFlags(stdout)).toEqual(expect.arrayContaining(flags));
});

test.each(["send", "create"])(
  "thread %s --help lists the bare --json output switch beside the --json <object> input",
  async (verb) => {
    const { stdout, code } = await cli(["thread", verb, "--help"]);

    expect(code).toBe(0);
    expect(jsonLines(stdout)).toEqual({
      flags: ["--json", "--json <object>, --input <file|->"],
      adjacent: true,
    });
  },
);

test("install --help lists a flag for every field of the install schema", async () => {
  const flags = schemaFlags("install");

  const { stdout, code } = await cli(["install", "--help"]);

  expect(code).toBe(0);
  expect(flags).toContain("--ref");
  expect(helpFlags(stdout)).toEqual(expect.arrayContaining(flags));
});

test("create --wait --json prints the whole read once the first turn ended", async () => {
  const { stdout, code } = await cli([
    "thread",
    "create",
    "--harness",
    "echo",
    "--prompt",
    "hi",
    "--wait",
    "--json",
  ]);

  expect(code).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({
    kind: "ok",
    thread: { harness: "echo" },
    turn: { turn_id: "t0001", status: "success", response: "echo: hi" },
  });
});

test("send reads a message of - from stdin and --wait prints the turn's response", async () => {
  const thread = await blankThread();

  const sent = await cli(
    ["thread", "send", "--thread", thread, "--message", "-", "--wait"],
    "second",
  );

  expect({ stdout: sent.stdout, code: sent.code }).toEqual({ stdout: "echo: second\n", code: 0 });
});

test("--wait exits 1 with the harness's error when the turn fails", async () => {
  const thread = await blankThread();
  rig.set(KIT_ENV.mode, "fail");

  const sent = await cli(["thread", "send", "--thread", thread, "--message", "hi", "--wait"]);

  expect({ code: sent.code, said: sent.stderr.includes(FAIL_TEXT) }).toEqual({
    code: 1,
    said: true,
  });
});

test("--wait exits 2 with the thread's state when --wait-ms runs out first", async () => {
  rig.hold();
  client = clientFor(rig);
  const created = ok(await client.thread_create({ harness: "echo", prompt: "first" }));
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const sent = await cli([
    "thread",
    "send",
    "--thread",
    created.thread.thread,
    "--message",
    "second",
    "--wait",
    "--wait-ms",
    "1",
    "--json",
  ]);

  expect({ code: sent.code, read: JSON.parse(sent.stdout) }).toMatchObject({
    code: 2,
    read: { thread: { status: "running" }, turn: { turn_id: "t0002", status: "queued" } },
  });
});

test("--wait exits 1 when the call is refused", async () => {
  const sent = await cli(["thread", "send", "--thread", "nope", "--message", "hi", "--wait"]);

  expect(sent.code).toBe(1);
  expect(sent.stderr).toContain("error: not_found:");
});

test("a usage error in the thread group exits 64", async () => {
  const { code } = await cli(["thread", "send", "--bogus", "x"]);

  expect(code).toBe(64);
});

test("devices prints the SDK's devices answer", async () => {
  const { stdout, code } = await cli(["devices"]);

  expect(code).toBe(0);
  expect(JSON.parse(stdout)).toEqual(await client.devices());
});

const scripted = (...answers: object[]) => {
  const asked: number[] = [];
  const read = async (wait_ms: number) => {
    asked.push(wait_ms);
    return answers.shift();
  };
  return { read, asked };
};

test("a budget past one read's limit is spent across reads by the time each read reports", async () => {
  const running = (waited_ms: number) => ({
    turn: { turn_id: "t0001", status: "running" },
    wait: { waited_ms, ended: false },
  });
  const { read, asked } = scripted(running(500_000), running(500_000));

  const waited = await awaitTurn(read, "t0001", 1_000_000);

  expect(asked).toEqual([READ_LIMIT_MS, 500_000]);
  expect(waited).toMatchObject({ kind: "open", waited_ms: 1_000_000 });
});

// What a wait wrote to stderr, and the exit code it set.
const recorded = () => {
  const said: string[] = [];
  const io = {
    out: () => undefined,
    err: (text: string) => void said.push(text),
    stdin: () => new Blob([]).stream(),
  };
  return { said, io };
};

test("--wait exits 1 when a turn sent after it hides the outcome of the turn it waited on", async () => {
  const { read } = scripted({
    turn: { turn_id: "t0002", status: "success", response: "later" },
    wait: { waited_ms: 5, ended: true },
  });
  const { io } = recorded();

  const code = report(await awaitTurn(read, "t0001", Number.POSITIVE_INFINITY), false, io);

  expect(code).toBe(1);
});

test("--wait exits 1 with the reason when the send's steer failed, and reads nothing", async () => {
  let asked = 0;
  const answering = (answer: () => object) =>
    op({
      description: "",
      input: s.json<Record<string, unknown>>({
        type: "object",
        properties: { thread: { type: "string" }, message: { type: "string" } },
      }),
      run: () => Promise.resolve(answer()),
    });
  const { said, io } = recorded();
  let code: number | undefined;
  const thread = withWaits(
    {
      send: answering(() => ({ delivery: "steer", status: "failed", reason: "no runner took it" })),
      create: answering(() => ({})),
      read: answering(() => ({ asked: (asked += 1) })),
    },
    { asJson: false, io, setExitCode: (set) => (code = set) },
  );

  await thread["send"]?.invoke({ thread: "t", message: "hi", wait: true });

  expect({ code, reason: said.some((line) => line.includes("no runner took it")), asked }).toEqual({
    code: 1,
    reason: true,
    asked: 0,
  });
});

test("a quiet thread whose newest turn came later does not answer for the turn waited on", async () => {
  const { read } = scripted({
    turn: { turn_id: "t0002", status: "success", response: "later" },
    wait: { waited_ms: 5, ended: true },
  });

  const waited = await awaitTurn(read, "t0001", Number.POSITIVE_INFINITY);

  expect(waited).toMatchObject({ kind: "unseen", turn_id: "t0001" });
});
