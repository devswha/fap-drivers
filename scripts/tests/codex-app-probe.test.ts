import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Host } from "../src/driver-kit/contract.ts";
import type { Clock } from "../src/driver-kit/rpc-answers.ts";
import { systemClock } from "../src/driver-kit/rpc-answers.ts";
import { HANDSHAKE_MS } from "../src/drivers/codex-app/client.ts";
import { ownUsable, probeFile } from "../src/drivers/codex-app/probe.ts";

const FAKE = join(import.meta.dir, "support", "fake-codex-app-server.ts");
const real = { ...fs };

// A fault in front of the real readFileSync: when `claim` is read, its holder first writes the
// answer and ends, which is the moment a process that lost the create race reads it.
let finishBeforeRead: { claim: string; answer: string; body: string } | undefined;
void mock.module("node:fs", () => ({
  ...real,
  readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
    const fault = finishBeforeRead;
    if (fault !== undefined && args[0] === fault.claim) {
      finishBeforeRead = undefined;
      real.writeFileSync(fault.answer, fault.body);
      real.rmSync(fault.claim);
    }
    return real.readFileSync(...args);
  },
}));

let base: string;

beforeEach(() => {
  base = real.mkdtempSync(join(real.realpathSync(tmpdir()), "codex-app-probe-"));
});

afterEach(() => {
  finishBeforeRead = undefined;
  real.rmSync(base, { recursive: true, force: true });
});

const host = (): Host => ({
  env: { ...process.env, CODEX_HOME: join(base, "home") },
  home: base,
  state_dir: join(base, "state"),
  which: () => undefined,
});

const keyOf = (binary: string): string => {
  const path = real.realpathSync(binary);
  const { size, mtimeMs } = real.statSync(path);
  return `${path}:${size}:${mtimeMs}`;
};

const claimed = (at: Host, pid: string): { file: string; claim: string; key: string } => {
  const key = keyOf(FAKE);
  const file = probeFile(at, key);
  real.mkdirSync(join(file, ".."), { recursive: true });
  real.writeFileSync(`${file}.claim`, pid);
  return { file, claim: `${file}.claim`, key };
};

test("a claim gone by the time it is read yields its holder's answer, not an error", async () => {
  const at = host();
  const { file, claim, key } = claimed(at, String(process.pid));
  const answer = { ok: false, reason: "handshake_failed", next_action: "kept by the holder" };
  finishBeforeRead = { claim, answer: file, body: JSON.stringify({ key, usable: answer }) };

  const usable = await ownUsable(systemClock)(at, FAKE);

  expect(usable).toEqual(answer);
});

test("a claim older than a holder can take is taken over even when its pid is alive", async () => {
  const at = host();
  const { file, claim, key } = claimed(at, String(process.pid));
  const hourAgo = new Date(Date.now() - 3_600_000);
  real.utimesSync(claim, hourAgo, hourAgo);
  const waits: number[] = [];
  // The waiter's deadline passes at once; every other wait lasts until it is called off.
  const clock: Clock = {
    sleep: (ms, signal) => {
      if (ms === HANDSHAKE_MS * 2) {
        waits.push(ms);
        return Promise.resolve();
      }
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve()));
    },
  };

  const usable = await ownUsable(clock)(at, FAKE);

  expect(usable).toEqual({ ok: true });
  expect(waits).toEqual([]);
  expect(JSON.parse(real.readFileSync(file, "utf8"))).toEqual({ key, usable: { ok: true } });
  expect(real.existsSync(claim)).toBe(false);
});
