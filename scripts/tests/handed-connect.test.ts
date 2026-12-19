import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ok, quietAll, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// What a device child is handed is what connect({ env }) added beyond this process's environment
// at connect, whatever this process sets later. It goes to the runner alone, never through the
// environment of a helper on the way, and a handover that fails leaves no thread or turn behind.

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig();
  rig.set("FAKE_HC_CLEAN_ENV", "1");
  reach = makeReach(rig, "hc");
});

afterEach(async () => {
  rig.release();
  await quietAll(reach.there);
  rig.dispose();
});

const NAME = "HARNESS_TEST_COLOR";
const hash = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
const far = (extra: Record<string, string> = {}) => reach.client(extra).device("far-box");
const refusedFor = (reason: string, names: readonly string[]) => ({
  kind: "error",
  error: { code: "unsupported", details: { reason, names } },
});

const childSees = async (client: ReturnType<typeof far>) => {
  const created = ok(await client.thread_create({ harness: "echo", prompt: `env-hash ${NAME}` }));
  const read = ok(await client.thread_read({ thread: created.thread.thread, wait_ms: WAIT_MS }));
  return read.turn?.response;
};

test("a value handed in connect({ env }) stays handed after this process sets the same value", async () => {
  const value = `synthetic-${crypto.randomUUID()}`;
  const client = far({ [NAME]: value });
  rig.set(NAME, value);

  expect(await childSees(client)).toBe(`echo: ${hash(value)}`);
});

test("a value this process had at connect is not handed after this process changes it", async () => {
  const value = `synthetic-${crypto.randomUUID()}`;
  rig.set(NAME, value);
  const client = far({ [NAME]: value });
  rig.set(NAME, `synthetic-${crypto.randomUUID()}`);

  expect(await childSees(client)).toBe("echo: missing");
});

const unusableFifo = () => reach.program("mkfifo", "exit 1");

test("a create whose handover pipe cannot be made is refused and leaves no thread on the device", async () => {
  const handed = far({ PATH: unusableFifo(), [NAME]: "synthetic-blue-value" });

  const refused = await handed.thread_create({ harness: "echo", prompt: "hello" });
  const rows = ok(await reach.there.here.thread_list({ all_scope: true })).threads;

  expect(refused).toMatchObject(refusedFor("env_not_applied", [NAME]));
  expect(rows).toEqual([]);
});

test("a send whose handover pipe cannot be made is refused and leaves no turn queued", async () => {
  const PATH = unusableFifo();
  const created = ok(await far({ PATH }).thread_create({ harness: "echo", name: "idle" }));

  const refused = await far({ PATH, [NAME]: "synthetic-blue-value" }).thread_send({
    thread: created.thread.thread,
    message: "hello",
  });
  const rows = ok(await reach.there.here.thread_list({ all_scope: true })).threads;

  expect(refused).toMatchObject(refusedFor("env_not_applied", [NAME]));
  expect(rows).toMatchObject([{ turns: 0 }]);
});

test("the helper that makes the handover pipe gets no handed value in its environment or arguments", async () => {
  const value = `synthetic-${crypto.randomUUID()}`;
  const flags = join(rig.base, "helper-flags");
  const mkfifo = Bun.which("mkfifo");
  if (mkfifo === null) throw new Error("no mkfifo on PATH");
  const PATH = reach.program(
    "mkfifo",
    [
      `env=absent; [ -z "\${${NAME}:-}" ] || env=present`,
      `args=absent; for arg; do case "$arg" in *${value}*) args=present ;; esac; done`,
      `printf '%s %s\\n' "$env" "$args" > '${flags}'`,
      `exec '${mkfifo}' "$@"`,
    ].join("\n"),
  );

  const seen = await childSees(far({ PATH, [NAME]: value }));

  expect(seen).toBe(`echo: ${hash(value)}`);
  expect(readFileSync(flags, "utf8")).toBe("absent absent\n");
}, 60_000);

for (const transport of ["hc", "ssh"] as const) {
  test(`the caller's ${transport} transport gets no handed value in its environment`, async () => {
    const through = transport === "hc" ? reach : makeReach(rig, "ssh");
    const value = `synthetic-${crypto.randomUUID()}`;
    const seen = join(rig.base, `${transport}-saw-value`);
    const fake = join(rig.base, "reach-bin", transport);
    const PATH = through.program(
      transport,
      `[ -z "\${${NAME}:-}" ] || : > '${seen}'\nexec '${fake}' "$@"`,
    );

    const child = await childSees(through.client({ PATH, [NAME]: value }).device("far-box"));

    expect(child).toBe(`echo: ${hash(value)}`);
    expect(existsSync(seen)).toBe(false);
  }, 60_000);
}

test("the receiver's model preflight reads only its helper environment", async () => {
  const PATH = reach.program(
    "agy",
    `[ "$1" = models ] && [ -z "\${${NAME}+set}" ] || exit 1\nprintf 'test-model\\tSynthetic\\n'`,
  );
  const result = await far({ PATH, [NAME]: "synthetic-violet-value" }).thread_create({
    harness: "agy",
    model: "test-model",
  });
  expect(result.kind).toBe("ok");
});

test("a legal name that is also an Object member, __proto__, reaches the device child", async () => {
  const value = `synthetic-${crypto.randomUUID()}`;
  const probe = join(rig.base, "env-probe");
  writeFileSync(
    probe,
    [
      "#!/usr/bin/env bun",
      'const found = Object.entries(process.env).find(([key]) => key === "__proto__")?.[1];',
      "await Bun.stdin.text();",
      'const hash = (text) => new Bun.CryptoHasher("sha256").update(text).digest("hex");',
      'console.log(JSON.stringify({ type: "text", text: found === undefined ? "missing" : hash(found) }));',
      'console.log(JSON.stringify({ type: "done" }));',
    ].join("\n"),
    { mode: 0o755 },
  );
  const echo = JSON.stringify(join(import.meta.dir, "support", "echo-driver.ts"));
  writeFileSync(
    join(rig.base, "drivers", "env-probe.ts"),
    `import { driver as echo } from ${echo};\nexport const driver = (kit) => ({ ...echo(kit), id: "env-probe", locate: () => ${JSON.stringify(probe)} });\n`,
  );
  const client = reach.client(Object.fromEntries([["__proto__", value]])).device("far-box");

  const created = ok(await client.thread_create({ harness: "env-probe", prompt: "probe" }));
  const read = ok(await client.thread_read({ thread: created.thread.thread, wait_ms: WAIT_MS }));

  expect(read.turn).toMatchObject({ status: "success", response: hash(value) });
});
