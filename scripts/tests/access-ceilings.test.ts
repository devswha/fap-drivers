import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { Harness } from "../sdk.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { ThreadId, TurnId } from "../src/core/primitives/ids.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { readResult } from "../src/core/thread-store/turns.ts";
import { defaultPreset } from "../src/driver-kit/capabilities.ts";
import { setCeilings } from "./support/ceilings.ts";
import { clientFor, ok, quietAll, refusal, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A host's access and preset ceilings (core/env-secrets/access.ts), as its owner writes them in
// ~/.config/fap-drivers/access.json, judged through the faces a caller uses.

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
});

afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

const helloOf = async (harness: Harness) => {
  const answer = ok(await harness.call("hello", {}));
  return { access: answer["access"], preset_ceiling: answer["preset_ceiling"] };
};

const detailsOf = (result: {
  readonly kind: string;
  readonly error?: { readonly details?: object };
}) => result.error?.details;

test("with no access.json a host reports full and full-access, and answers every op as before", async () => {
  expect(await helloOf(client)).toEqual({ access: "full", preset_ceiling: "full-access" });
  ok(
    await client.thread_create({ harness: "echo", name: "open", permission_preset: "full-access" }),
  );
});

test("access read: hello says so, reads answer, and every op above read is refused before it runs", async () => {
  setCeilings(rig.base, JSON.stringify({ access: "read" }));
  expect(await helloOf(client)).toEqual({ access: "read", preset_ceiling: "full-access" });
  ok(await client.thread_list({}));
  ok(await client.harnesses({}));

  const created = await client.thread_create({ harness: "echo", name: "nope" });
  const installed = await client.call("install", {});
  expect([refusal(created), refusal(installed)]).toEqual([
    { code: "scope_denied", reason: "access_ceiling" },
    { code: "scope_denied", reason: "access_ceiling" },
  ]);
  expect(detailsOf(created)).toMatchObject({
    op: "thread_create",
    access: "operate",
    ceiling: "read",
  });
  expect(detailsOf(installed)).toMatchObject({ op: "install", access: "full", ceiling: "read" });
  expect(ok(await client.thread_list({})).threads).toEqual([]);
});

test("access operate: thread ops answer and install, the one full op, is refused", async () => {
  setCeilings(rig.base, JSON.stringify({ access: "operate" }));
  const made = ok(await client.thread_create({ harness: "echo", name: "kept" }));
  ok(await client.thread_rename({ thread: made.thread.thread, alias: "k" }));
  expect(refusal(await client.call("install", {}))).toEqual({
    code: "scope_denied",
    reason: "access_ceiling",
  });
});

test("a change to access.json applies to the next call, with no restart", async () => {
  ok(await client.thread_create({ harness: "echo", name: "before" }));
  setCeilings(rig.base, JSON.stringify({ access: "read" }));
  expect(refusal(await client.thread_create({ harness: "echo", name: "after" }))).toEqual({
    code: "scope_denied",
    reason: "access_ceiling",
  });
});

for (const [label, body] of [
  ["not JSON", "{ access: read"],
  ["an unknown field", JSON.stringify({ access: "full", acess: "read" })],
  ["an unknown level", JSON.stringify({ access: "admin" })],
  ["an unknown preset", JSON.stringify({ preset_ceiling: "yolo" })],
] as const) {
  test(`an access.json with ${label} fails closed: read and read-only, and the refusal says why`, async () => {
    setCeilings(rig.base, body);
    expect(await helloOf(client)).toEqual({ access: "read", preset_ceiling: "read-only" });
    const created = await client.thread_create({ harness: "echo" });
    expect(refusal(created)).toEqual({ code: "scope_denied", reason: "access_ceiling" });
    expect(detailsOf(created)).toHaveProperty("config_problem");
  });
}

test("preset ceiling auto: a named preset above it is refused before any thread exists", async () => {
  setCeilings(rig.base, JSON.stringify({ preset_ceiling: "auto" }));
  const created = await client.thread_create({ harness: "echo", permission_preset: "full-access" });
  expect(refusal(created)).toEqual({ code: "scope_denied", reason: "preset_ceiling" });
  expect(detailsOf(created)).toMatchObject({
    field: "permission_preset",
    preset: "full-access",
    ceiling: "auto",
    allowed: ["auto", "accept-edits", "read-only"],
  });
  expect(ok(await client.thread_list({})).threads).toEqual([]);
});

test("preset ceiling auto: a create that names none runs with the harness's default under it", async () => {
  setCeilings(rig.base, JSON.stringify({ preset_ceiling: "auto" }));
  const made = ok(await client.thread_create({ harness: "echo", name: "clamped" }));
  expect(made.thread.permission_preset).toBe("auto");
  const named = ok(await client.thread_create({ harness: "echo", permission_preset: "read-only" }));
  expect(named.thread.permission_preset).toBe("read-only");
});

test("below full-access, extra_args and checks are refused: either could run above the preset", async () => {
  setCeilings(rig.base, JSON.stringify({ preset_ceiling: "accept-edits" }));
  const argued = await client.thread_create({ harness: "echo", extra_args: ["--yolo"] });
  const checked = await client.thread_create({
    harness: "echo",
    checks: [{ id: "probe", command: "true" }],
  });
  expect([detailsOf(argued), detailsOf(checked)]).toMatchObject([
    { reason: "preset_ceiling", field: "extra_args" },
    { reason: "preset_ceiling", field: "checks" },
  ]);
});

test("a thread made at full-access gets no new turn once the ceiling drops below its preset", async () => {
  const made = ok(await client.thread_create({ harness: "echo", name: "wide" }));
  setCeilings(rig.base, JSON.stringify({ preset_ceiling: "read-only" }));
  const sent = await client.thread_send({ thread: made.thread.thread, message: "hi" });
  expect(refusal(sent)).toEqual({ code: "scope_denied", reason: "preset_ceiling" });
  expect(detailsOf(sent)).toMatchObject({ preset: "full-access", ceiling: "read-only" });
});

test("turns queued before the ceiling drops under their thread are refused at dequeue, unstarted; the running one ends", async () => {
  rig.hold();
  const holding = clientFor(rig);
  const made = ok(await holding.thread_create({ harness: "echo", prompt: "running" }));
  const thread = made.thread.thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  for (const message of ["queued one", "queued two"])
    ok(await holding.thread_send({ thread, message, delivery: "follow_up" }));
  setCeilings(rig.base, JSON.stringify({ preset_ceiling: "read-only" }));
  // What a new send gets now is what the queued turns must end with.
  const sent = await holding.thread_send({ thread, message: "new" });
  rig.release();
  await quietAll(holding);

  const dir = threadPath(holding.settings.stateDir, ThreadId(thread));
  const [running, one, two] = await Promise.all(
    ["t0001", "t0002", "t0003"].map((turn) => readResult(dir, TurnId(turn))),
  );
  expect(running).toMatchObject({ status: "success", response: "echo: running" });
  const ended = (result: typeof one) => ({
    status: result?.status,
    error: result?.error,
    exit_code: result?.exit_code,
  });
  // No exit code: the harness never started for them.
  const refused = {
    status: "error" as const,
    error: `scope_denied: ${sent.kind === "error" ? sent.error.message : ""}`,
    exit_code: undefined,
  };
  expect([ended(one), ended(two)]).toEqual([refused, refused]);
  expect(refusal(sent)).toEqual({ code: "scope_denied", reason: "preset_ceiling" });
});

test("the command line face refuses an op above the ceiling the way the SDK does", async () => {
  setCeilings(rig.base, JSON.stringify({ access: "read" }));
  const child = Bun.spawn([process.execPath, "cli.ts", "call", "thread_create", "-"], {
    cwd: join(import.meta.dir, ".."),
    env: testEnv(rig),
    stdin: new Blob([JSON.stringify({ harness: "echo" })]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const answer: unknown = JSON.parse(await new Response(child.stdout).text());
  await child.exited;
  expect(answer).toMatchObject({
    kind: "error",
    error: { code: "scope_denied", details: { reason: "access_ceiling", op: "thread_create" } },
  });
});

test("a default preset is the most permissive one the harness lists at or under the ceiling", () => {
  const codex = { presets: ["full-access", "auto", "read-only"] } as const;
  expect(defaultPreset(codex)).toBe("full-access");
  expect(defaultPreset(codex, "auto")).toBe("auto");
  expect(defaultPreset(codex, "accept-edits")).toBe("read-only");
  expect(defaultPreset({ presets: ["auto", "full-access"] }, "full-access")).toBe("full-access");
  // Nothing listed under the ceiling: the first listed, which the ceiling check then refuses.
  expect(defaultPreset({ presets: ["full-access"] }, "read-only")).toBe("full-access");
});
