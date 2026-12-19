import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { ok, quiet, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A value a runner was handed stays out of every turn's logs, whoever sent the turn; a call is
// accepted only once its runner took the handover; a terminal-wire thread is refused by name on
// every path; a receiver older than the envelope is named as the one to update; the thread hooks
// a device runs outside a turn get what the caller handed over.

let rig: Rig;
let reach: Reach | undefined;

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  rig.release();
  if (reach !== undefined) await quietAll(reach.there);
  reach = undefined;
  rig.dispose();
});

const NAME = "HARNESS_TEST_COLOR";
const VALUE = "synthetic-handed-value-7f3a";
const refusedFor = (reason: string, names: readonly string[]) => ({
  kind: "error",
  error: { code: "unsupported", details: { reason, names } },
});

test("a later turn sent without env, run by the runner that was handed one, logs none of it", async () => {
  rig.hold();
  const handed = connect({ env: { ...testEnv(rig), [NAME]: VALUE }, home: rig.base });
  const plain = connect({ env: testEnv(rig), home: rig.base });
  const { thread } = ok(await handed.thread_create({ harness: "echo", prompt: "first" })).thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  ok(await plain.thread_send({ thread, message: `warn-env ${NAME}` }));
  rig.release();
  await quiet(plain, thread);

  const turns = join(threadPath(plain.settings.stateDir, thread), "turns");
  const logged = readdirSync(turns)
    .map((slot) => join(turns, slot, "stderr.log"))
    .filter(existsSync)
    .map((path) => readFileSync(path, "utf8"))
    .join("");
  expect(logged).toContain("Ignoring extra certs");
  expect(logged).not.toContain(VALUE);
});

test("a send with env to a terminal-wire thread made without it is refused by name", async () => {
  const through = makeReach(rig, "hc");
  reach = through;
  const specs = join(rig.base, "specs");
  mkdirSync(specs, { recursive: true });
  writeFileSync(
    join(specs, "term.json"),
    JSON.stringify({
      fap: 1,
      id: "term-echo",
      label: "A terminal agent",
      wire: "terminal",
      command: [join(import.meta.dir, "support", "fake-fap.ts")],
    }),
  );
  const plain = through.client({ FAP_DRIVERS_PATH: specs });
  const handed = through.client({ FAP_DRIVERS_PATH: specs, [NAME]: "synthetic-blue-value" });
  const { thread } = ok(await plain.thread_create({ harness: "term-echo" })).thread;

  const sent = await handed.thread_send({ thread, message: "hello" });

  expect(sent).toMatchObject(refusedFor("env_terminal", [NAME]));
  expect(ok(await plain.thread_read({ thread })).thread).toMatchObject({ turns: 0 });
});

// The skill before the envelope: a forwarded create with no top-level env_given is refused as
// coming from an outdated caller, as that skill's cli.ts did.
const PREVIOUS_CLI = [
  "const json = JSON.parse((await Bun.stdin.text()) || '{}');",
  "const answer = typeof json.env_given === 'boolean'",
  "  ? { kind: 'ok' }",
  "  : { kind: 'error', error: { code: 'invalid_arguments', message: 'A forwarded thread_create must say whether its caller was given env.', next_action: 'Install the current skill on the calling machine: device(name).install().', details: { reason: 'caller_outdated' } } };",
  "console.log(JSON.stringify(answer));",
].join("\n");

const replaceSkill = (far: string, cli: string): void => {
  const skill = join(far, ".agents", "skills", "fap-drivers");
  unlinkSync(skill);
  mkdirSync(join(skill, "scripts"), { recursive: true });
  writeFileSync(join(skill, "scripts", "cli.ts"), cli);
};

test("a receiver from before the envelope is named as the one to update, with the names", async () => {
  const through = makeReach(rig, "ssh");
  reach = through;
  replaceSkill(through.far, PREVIOUS_CLI);

  const made = await through
    .client({ [NAME]: "synthetic-blue-value" })
    .device("far-box")
    .thread_create({ harness: "echo", prompt: "far" });

  expect(made).toMatchObject({
    kind: "error",
    error: {
      code: "unsupported",
      details: { device: "far-box", reason: "env_unsupported", names: [NAME] },
    },
  });
  const next = made.kind === "error" ? made.error.next_action : undefined;
  expect(next).toContain('device("far-box").install()');
});

// A receiver that notes which calls arrived with handed names, and answers each as done.
const NOTING_CLI = (log: string) =>
  [
    "const text = (await Bun.stdin.text()) || '{}';",
    "const json = JSON.parse(text);",
    "const env = json.env && typeof json.env === 'object' ? Object.keys(json.env) : [];",
    `require('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv[3] + ' ' + env.join(',') + '\\n');`,
    "const thread = (json.params ?? json).thread;",
    "console.log(JSON.stringify({ kind: 'ok', thread: { thread, status: 'idle', model: 'm2' }, closed: true, reason: 'closed', changed: true }));",
  ].join("\n");

test("the model, reasoning and close hooks a device runs get the caller's handed names", async () => {
  const through = makeReach(rig, "ssh");
  reach = through;
  const handed = through.client({ [NAME]: "synthetic-blue-value" });
  ok(await through.client().device("far-box").thread_create({ harness: "echo", name: "afar" }));
  await quietAll(through.there);
  const log = join(rig.base, "noted.log");
  replaceSkill(through.far, NOTING_CLI(log));

  await handed.thread_set_model({ thread: "afar", model: "m2" });
  await handed.thread_set_reasoning({ thread: "afar", level: "high" });
  await handed.thread_close({ thread: "afar" });

  const noted = readFileSync(log, "utf8").trim().split("\n");
  for (const op of ["thread_set_model", "thread_set_reasoning", "thread_close"]) {
    expect(noted).toContain(`${op} ${NAME}`);
  }
});
