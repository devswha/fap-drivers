import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { resolveSettings } from "../src/core/env-secrets/env.ts";
import { isRecord } from "../src/core/disk/files.ts";
import type { Transport } from "../src/device/reach.ts";
import { readOn } from "../src/link/exec.ts";
import { clientFor, ok, quietAll, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
let reach: Reach | undefined;

beforeEach(() => {
  rig = makeRig();
  reach = undefined;
});

afterEach(async () => {
  rig.release();
  if (reach !== undefined) await quietAll(reach.there);
  // A device thread's pointer is followed through the reach, so the client that has one asks.
  await quietAll(reach?.client() ?? clientFor(rig));
  rig.dispose();
});

const over = (transport: Transport): Reach => {
  reach = makeReach(rig, transport);
  return reach;
};

const codeOf = (result: { readonly kind: string; readonly error?: { readonly code: string } }) =>
  result.error?.code ?? result.kind;

const roundTrip = async (transport: Transport) => {
  const there = over(transport).client({ PI_SESSION_ID: "caller-thread-9" }).device("far-box");

  const created = ok(await there.thread_create({ harness: "echo", prompt: "from here" }));
  const { thread } = created.thread;
  const read = ok(await there.thread_read({ thread, wait_ms: WAIT_MS }));

  expect(created.thread).toMatchObject({ parent_thread: "caller-thread-9" });
  expect(read.turn).toMatchObject({ status: "success", response: "echo: from here" });
};

test("a call to another machine round-trips over ssh", async () => {
  await roundTrip("ssh");
});

test("a call to another machine round-trips over herdr-core, its runner a terminal there", async () => {
  await roundTrip("hc");

  const kinds = reach?.starts().map((line) => line.kind) ?? [];
  expect(kinds).toContain("terminal");
});

test("a device receipt names device paths as remote and its watch command runs on the caller", async () => {
  const there = over("ssh").client().device("far-box");

  const created = ok(await there.thread_create({ harness: "echo", prompt: "watch me" }));

  const receipt = created.prompt;
  expect(receipt).toMatchObject({
    device: "far-box",
    turn_id: "t0001",
    remote_result_path: expect.any(String),
  });
  expect(receipt).not.toHaveProperty("result_path");
  expect(receipt?.watch_command).toBe(
    `FAP_DRIVERS_STATE='${join(rig.base, "state")}' bun '${join(import.meta.dir, "..", "cli.ts")}' watch 'far-box/${created.thread.thread}' --from 't0001'`,
  );
});

test("a refusal on the device comes back with its own code", async () => {
  const there = over("ssh").client().device("far-box");

  const refused = await there.thread_read({ thread: "no-such-thread" });

  expect(codeOf(refused)).toBe("not_found");
});

test("an answer that is not JSON is a device that did not answer", async () => {
  const there = over("ssh").client({ FAKE_REACH_OUTPUT: "Welcome to far-box" }).device("far-box");

  const refused = await there.thread_list();

  expect(codeOf(refused)).toBe("device_unavailable");
});

test("a list from a device that also lists threads it points to keeps that device's own", async () => {
  // What a device answered before it listed its own threads only: one of its threads, then a
  // thread it holds on a third machine.
  const own = {
    thread: "0199-own",
    name: "resident",
    harness: "echo",
    status: "idle",
    cwd: "/work",
    model: "m1",
    permission_preset: "full-access",
    handed_skills: 0,
    memory_dirs: [],
    turns: 0,
    queued: 0,
    created_at: "2026-11-23T00:00:00.000Z",
    updated_at: "2026-11-23T00:00:00.000Z",
  };
  const pointed = { thread: "third-box/0199-far", device: "third-box", name: "onward" };
  const answer = JSON.stringify({ kind: "ok", threads: [own, pointed], scope: "all" });
  const there = over("ssh").client({ FAKE_REACH_OUTPUT: answer }).device("far-box");

  const { threads } = ok(await there.thread_list());

  expect(threads).toEqual([
    expect.objectContaining({ thread: "far-box/0199-own", device: "far-box", name: "resident" }),
  ]);
});

test("a link that drops is unavailable, with the output tail and the install hint", async () => {
  const there = over("ssh").client({ FAKE_REACH_FAIL: "255" }).device("far-box");

  const refused = await there.thread_list();

  expect(refused).toMatchObject({
    kind: "error",
    error: {
      code: "device_unavailable",
      details: { device: "far-box", output: "connect to host: timed out" },
    },
  });
  expect(refused.kind === "error" ? refused.error.next_action : "").toContain("install(");
});

test("a machine without the skill is unavailable and names install()", async () => {
  const opened = over("hc");
  unlinkSync(join(opened.far, ".agents", "skills", "fap-drivers"));

  const listed = await opened.client().device("far-box").thread_list();
  const created = await opened
    .client()
    .device("far-box")
    .thread_create({ harness: "echo", prompt: "hi" });

  expect(codeOf(listed)).toBe("device_unavailable");
  expect(codeOf(created)).toBe("device_unavailable");
  expect(created.kind === "error" ? created.error.next_action : "").toContain("install()");
});

test("a device name that would need quoting never reaches the reach", async () => {
  const opened = over("ssh");

  const refused = await opened.client().device("box; rm -rf ~").thread_list();

  expect(codeOf(refused)).toBe("invalid_arguments");
  expect(opened.starts()).toEqual([]);
});

test("a long read waits in slices, none longer than its bound, and stops at its deadline", async () => {
  const linked = over("ssh");
  const thread = "01a21800-0000-7000-8000-000000000001";
  // The clock steps 3 s a call: one for the deadline, two per slice, so a 30 s wait is five
  // slices. The far side is a stand-in that keeps each request it gets on stdin and answers at
  // once that the wait has not ended, so no remote start-up time decides the verdict.
  let at = 0;
  const now = (): number => (at += 3_000);
  const requests = join(rig.base, "requests.ndjson");
  const unended = JSON.stringify({
    kind: "ok",
    thread: { thread },
    items: [],
    wait: { ended: false },
  });
  const PATH = linked.program(
    "ssh",
    `input=$(cat); printf '%s\\n' "$input" >>"${requests}"; printf '%s' '${unended}'`,
  );
  const answer = await readOn(
    resolveSettings({ env: { ...linked.env, PATH }, home: rig.base }),
    "far-box",
    { thread, wait_ms: 30_000 },
    { slice_ms: 50, now },
  );

  const asked = readFileSync(requests, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line))
    .map((request) => (isRecord(request) ? request["wait_ms"] : undefined));
  expect(asked).toEqual([50, 50, 50, 50, 50]);
  const wait = answer["wait"];
  expect(isRecord(wait) ? wait["ended"] : undefined).toBe(false);
}, 60_000);

test("asking for another machine with no transport installed is unsupported", async () => {
  const bare = over("ssh").client({ FAP_DRIVERS_TRANSPORT: "", PATH: join(rig.base, "empty") });

  const refused = await bare.device("far-box").thread_list();

  expect(codeOf(refused)).toBe("unsupported");
});
