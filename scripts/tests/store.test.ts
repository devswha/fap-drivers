import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { childEnv } from "../src/core/env-secrets/env.ts";
import { CorruptStateError } from "../src/core/disk/files.ts";
import { ThreadId } from "../src/core/primitives/ids.ts";
import {
  readRecord,
  readSession,
  saveRecord,
  saveSession,
  threadPath,
  type ThreadRecord,
} from "../src/core/thread-store/store.ts";

const THREAD = ThreadId("01234567-89ab-cdef-0123-456789abcdef");

let state: string;

const record: ThreadRecord = {
  thread: THREAD,
  name: "landing page",
  harness: "gamma",
  driver: {
    id: "gamma",
    origin: "external",
    realpath: "/drivers/gamma.ts",
    sha256: "ab".repeat(32),
    contract_version: 1,
  },
  device: "0000000000004000800000000000000a",
  cwd: "/work",
  workspace: "/work",
  model: "m",
  reasoning: "high",
  permission_preset: "full-access",
  add_dirs: [],
  extra_args: ["--flag", "value"],
  handed_skills: 0,
  memory_dirs: [],
  created_at: "2026-11-23T00:00:00.000Z",
  updated_at: "2026-11-23T00:00:00.000Z",
};

beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), "omo-harness-store-"));
  // The thread's folder is made when the thread is created; the store writes into it.
  mkdirSync(threadPath(state, THREAD), { recursive: true });
});

afterEach(() => {
  rmSync(state, { recursive: true, force: true });
});

test("a saved thread record reads back with its harness, device, extra args and driver pin", async () => {
  await saveRecord(state, record);

  expect(await readRecord(threadPath(state, THREAD))).toEqual(record);
});

test("a thread record without a harness is corrupt state naming its file", async () => {
  await saveRecord(state, record);
  const path = join(threadPath(state, THREAD), "thread.json");
  const { harness: _dropped, ...rest } = record;
  writeFileSync(path, JSON.stringify(rest));

  const caught = await readRecord(threadPath(state, THREAD)).catch((error: unknown) => error);

  expect(caught).toBeInstanceOf(CorruptStateError);
  expect(caught instanceof CorruptStateError ? caught.path : undefined).toBe(path);
});

test("the session ref is kept in session.json with its file", async () => {
  const dir = threadPath(state, THREAD);

  await saveSession(dir, { id: "s-1", file: "/sessions/s-1.jsonl" });

  expect(await readSession(dir)).toEqual({ id: "s-1", file: "/sessions/s-1.jsonl" });
  expect(JSON.parse(readFileSync(join(dir, "session.json"), "utf8"))).toEqual({
    id: "s-1",
    file: "/sessions/s-1.jsonl",
  });
});

test("the child environment drops an empty certificate file and every scrubbed name", () => {
  const empty = join(state, "empty.pem");
  writeFileSync(empty, "");

  const env = childEnv(
    { SSL_CERT_FILE: empty, PI_SESSION: "x", OMO_STATE: "y", HOME: "/home", KEEP: "1" },
    { scrub: ["PI_*", "OMO_STATE"] },
  );

  expect(env).toEqual({ HOME: "/home", KEEP: "1", PATH: dirname(process.execPath) });
});

test("the child's PATH ends with the folder of the bun running this process, once", () => {
  const runtime = dirname(process.execPath);

  const bare = childEnv({ PATH: "/usr/bin:/bin" });
  const already = childEnv({ PATH: `${runtime}:/usr/bin` });

  expect(bare["PATH"]).toBe(`/usr/bin:/bin:${runtime}`);
  expect(already["PATH"]).toBe(`${runtime}:/usr/bin`);
});
