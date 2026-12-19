import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runConformance } from "../conformance.ts";
import { connect, type Harness } from "../sdk.ts";
import { parseFacts } from "../src/conformance/protocol.ts";
import { isRecord } from "../src/core/disk/files.ts";
import { parseEvent } from "../src/core/events/transcript.ts";
import { kit } from "../src/driver-kit/kit.ts";
import type { Preset } from "../src/driver-kit/capabilities.ts";
import { answerDialog } from "../src/driver-kit/omo-dialogs.ts";
import { driver } from "../src/drivers/omo-compatible.ts";
import { ok, quiet, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const FAKE_OMO = join(import.meta.dir, "support", "fake-omo-compatible.ts");
const DRIVER = join(import.meta.dir, "..", "src", "drivers", "omo-compatible.ts");
const PARENT = "parent-session-0001";

let rig: Rig;
let clients: Harness[];

type Names = Readonly<Record<string, string>>;

// The fake's own switches are this process's too, so a client is handed none of them.
const clientWith = (extra: Names, bins: Names = { "omo-compatible": FAKE_OMO }) => {
  for (const [name, value] of Object.entries(extra)) {
    if (name.startsWith("HARNESS_FAKE_")) rig.set(name, value);
  }
  const client = connect({ env: { ...testEnv(rig), ...extra }, home: rig.base, bins });
  clients.push(client);
  return client;
};

beforeEach(() => {
  rig = makeRig();
  clients = [];
});

afterEach(async () => {
  rig.release();
  await Promise.all(clients.map(quietAll));
  rig.dispose();
});

const facts = () => parseFacts(readFileSync(join(rig.base, "fake.ndjson"), "utf8"));
const launches = () => facts().flatMap((fact) => (fact.kind === "launch" ? [fact] : []));
const sent = (type: string) =>
  facts().flatMap((fact) => {
    if (fact.kind !== "stdin") return [];
    const frame: unknown = JSON.parse(fact.text);
    return isRecord(frame) && frame["type"] === type ? [frame] : [];
  });
const prompts = () => sent("prompt");
const flagOf = (argv: readonly string[] | undefined, name: string) => {
  const at = argv?.indexOf(name) ?? -1;
  return at === -1 ? undefined : argv?.[at + 1];
};

const twoRunnerLifetimes = async (client: Harness) => {
  const { thread } = ok(
    await client.thread_create({ harness: "omo-compatible", prompt: "a" }),
  ).thread;
  await quiet(client, thread);
  ok(await client.thread_send({ thread, message: "b" }));
  await quiet(client, thread);
  return thread;
};

test("an omo-compatible thread forks at launch with --fork, and the source is kept", async () => {
  const results = await runConformance(driver, {
    binary: FAKE_OMO,
    state_dir: join(rig.base, "kit"),
    surface: "default",
  });

  expect(results.filter((result) => result.verdict === "fail")).toEqual([]);
  expect(results.find((result) => result.clause.endsWith("FORK"))).toMatchObject({
    verdict: "pass",
  });
}, 240_000);

test("the omo-compatible driver fails no conformance clause against the fake, steer included", async () => {
  const results = await runConformance(driver, {
    binary: FAKE_OMO,
    state_dir: join(rig.base, "kit"),
  });

  expect(results.filter((result) => result.verdict === "fail")).toEqual([]);
  const verdict = (clause: string) => results.find((result) => result.clause === clause)?.verdict;
  expect([verdict("C07-STEER"), verdict("C08-LATE"), verdict("C15-ENV")]).toEqual([
    "pass",
    "pass",
    "pass",
  ]);
}, 240_000);

test("the child environment carries no PI_, SENPI_ or OMO_ name but the thread identity", async () => {
  // The probes are this process's own names, which the driver must scrub from its child.
  for (const name of ["PI_PROBE", "SENPI_PROBE", "OMO_PROBE"]) rig.set(name, "1");
  const client = clientWith({});
  const { thread } = ok(
    await client.thread_create({ harness: "omo-compatible", prompt: "go" }),
  ).thread;
  await quiet(client, thread);

  const identityKeysByLaunch = launches().map(({ env_keys }) =>
    env_keys
      .filter((key) => /^(PI|SENPI|OMO)_/.test(key) || /^FAP_DRIVERS_(THREAD|MACHINE)$/.test(key))
      .sort(),
  );
  // For one release the identity is handed under the names an older skill reads too.
  expect(identityKeysByLaunch).toEqual([
    ["FAP_DRIVERS_MACHINE", "FAP_DRIVERS_THREAD", "OMO_HARNESS_MACHINE", "OMO_HARNESS_THREAD"],
  ]);
});

test("a fresh thread with a parent launches with --spawned-by and the pointer heads the first message", async () => {
  const client = clientWith({ PI_SESSION_ID: PARENT });
  const { thread } = ok(
    await client.thread_create({ harness: "omo-compatible", prompt: "first" }),
  ).thread;
  await quiet(client, thread);

  const spawned: unknown = JSON.parse(flagOf(launches()[0]?.argv, "--spawned-by") ?? "null");
  expect(spawned).toEqual({ parentSessionId: PARENT, rootSessionId: PARENT, taskId: thread });
  const message = String(prompts()[0]?.["message"]);
  expect(message.startsWith(`You were started by omo thread \`${PARENT}\`.`)).toBe(true);
  expect(message.endsWith("first")).toBe(true);
});

test("a second runner lifetime resumes by --session <file> with no --spawned-by and no pointer", async () => {
  const client = clientWith({ PI_SESSION_ID: PARENT });
  const thread = await twoRunnerLifetimes(client);

  const read = ok(await client.thread_read({ thread }));

  const [first, second] = launches();
  const file = flagOf(second?.argv, "--session") ?? "";
  expect(first?.argv).not.toContain("--session");
  expect(second?.argv).not.toContain("--spawned-by");
  expect(file.endsWith(".jsonl")).toBe(true);
  expect(prompts()[1]?.["message"]).toBe("b");
  expect(read.turn).toMatchObject({ status: "success", response: "pong" });
}, 60_000);

test("a child that exits 78 with trust-load-mismatch ends the turn in error carrying that line", async () => {
  const folder = testEnv(rig)["FAP_DRIVERS_PATH"] ?? "";
  writeFileSync(
    join(folder, "omo-unscrubbed.ts"),
    [
      `import { driver as omo } from ${JSON.stringify(DRIVER)};`,
      "export const driver = (kit) => ({ ...omo(kit), id: 'omo-unscrubbed', scrub_env: [] });",
    ].join("\n"),
  );
  rig.set("OMO_PROBE", "1");
  const client = clientWith({}, { "omo-unscrubbed": FAKE_OMO });

  const created = ok(await client.thread_create({ harness: "omo-unscrubbed", prompt: "go" }));
  await quiet(client, created.thread.thread);
  const read = ok(await client.thread_read({ thread: created.thread.thread }));

  expect(read.turn).toMatchObject({ status: "error" });
  expect(read.turn?.error).toContain("trust-load-mismatch");
});

const askedTurn = async (preset: Preset, extra: Names = {}) => {
  const client = clientWith({ HARNESS_FAKE_ASK: "1", ...extra });
  const { thread } = ok(
    await client.thread_create({
      harness: "omo-compatible",
      prompt: "go",
      permission_preset: preset,
    }),
  ).thread;
  const read = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  const notices = readFileSync(join(rig.base, "state", "threads", thread, "events.ndjson"), "utf8")
    .split("\n")
    .flatMap((line) => {
      const event = parseEvent(line);
      return event?.kind === "notice" ? [event.text] : [];
    });
  return { turn: read.turn, answers: sent("extension_ui_response"), notices };
};

test("a permission dialog under full-access is answered Allow once", async () => {
  const { turn, answers, notices } = await askedTurn("full-access");

  expect(turn).toMatchObject({ status: "success", response: "pong" });
  expect(answers).toEqual([
    { type: "extension_ui_response", id: expect.any(String), value: "Allow once" },
  ]);
  expect(notices).toEqual(["allowed permission (full-access): Permission required: eval"]);
});

test.each(["auto", "accept-edits", "read-only"] as const)(
  "a permission dialog under %s is declined, so the turn ends instead of waiting",
  async (preset) => {
    const { turn, answers, notices } = await askedTurn(preset);

    expect(turn).toMatchObject({ status: "success", response: "pong" });
    expect(answers).toEqual([
      { type: "extension_ui_response", id: expect.any(String), cancelled: true },
    ]);
    expect(notices).toEqual([`declined permission (${preset}): Permission required: eval`]);
  },
);

test("a dialog raised while the session starts is answered and said once, before the turn's own", async () => {
  const { turn, answers, notices } = await askedTurn("auto", { HARNESS_FAKE_START_DIALOG: "1" });

  expect(turn).toMatchObject({ status: "success", response: "pong" });
  expect(answers.map((answer) => answer["cancelled"])).toEqual([true, true]);
  expect(notices).toEqual([
    "declined question (auto): Trust this folder?",
    "declined permission (auto): Permission required: eval",
  ]);
});

const PROMPT = {
  type: "extension_ui_request",
  id: "d1",
  method: "select",
  title: "Permission required: eval\n\nTool: eval",
  options: ["Allow once", "Allow always", "Deny", "Deny with feedback"],
  toolCallId: "toolu_1",
};

test("full-access approves only a select shaped exactly like omo's permission prompt", () => {
  const wider = ["Allow once", "Allow always", "Allow eval *", "Deny", "Deny with feedback"];
  const replies = [
    PROMPT,
    { ...PROMPT, options: wider },
    { ...PROMPT, options: ["Allow once", "Skip"] },
    { ...PROMPT, title: "Permission required:\n\nTool: eval" },
    { ...PROMPT, title: "Permission required: eval" },
    { ...PROMPT, title: "Permission required: eval\n" },
    { ...PROMPT, title: "Permission required: eval\n\n" },
    { ...PROMPT, toolCallId: undefined },
    { ...PROMPT, method: "confirm" },
  ].map((frame) => answerDialog(frame, "full-access")?.reply);

  const allowed = { type: "extension_ui_response", id: "d1", value: "Allow once" };
  const cancelled = { type: "extension_ui_response", id: "d1", cancelled: true };
  expect(replies).toEqual([allowed, allowed, ...Array.from({ length: 7 }, () => cancelled)]);
});

test("the binary is omo when present, else senpi, else pi", () => {
  const located = (present: readonly string[]) =>
    driver(kit).locate({
      env: {},
      home: rig.base,
      which: (binary) => (present.includes(binary) ? `/bin/${binary}` : undefined),
    });

  const found = [located(["pi", "senpi", "omo"]), located(["pi", "senpi"]), located(["pi"])];

  expect(found).toEqual(["/bin/omo", "/bin/senpi", "/bin/pi"]);
  expect(located([])).toBeUndefined();
});
