import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KIT_ENV } from "../src/conformance/protocol.ts";
import { handedEnv, resolveSettings } from "../src/core/env-secrets/env.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { existingHcSocket } from "../src/core/fleet/hc-socket.ts";
import { ok, quietAllWith, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// What a caller hands over in connect({ env }) reaches the child that runs its turn, on this
// machine or another, value for value; a call that cannot deliver it is refused before anything
// is created or queued.

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "hc");
});

afterEach(async () => {
  try {
    rig.release();
    await quietAllWith(reach.there, AbortSignal.timeout(WAIT_MS));
    await quietAllWith(reach.client(), AbortSignal.timeout(WAIT_MS));
  } finally {
    try {
      rig.dispose();
    } finally {
      rig.restoreEnv();
    }
  }
});

// The reach's environment was taken before the hold, so the hold switches go in by name.
const holdSwitches = () => ({
  [KIT_ENV.mode]: "hold",
  [KIT_ENV.hold]: rig.held.slice(0, -".held".length),
});

test("a send whose names the working runner lacks is refused before anything is queued", async () => {
  const hold = holdSwitches();
  const plain = reach.client(hold);
  const created = ok(await plain.thread_create({ harness: "echo", prompt: "held" }));
  const { thread } = created.thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const handed = reach.client({ ...hold, HARNESS_TEST_TOKEN: "synthetic-token-value" });
  const refused = await handed.thread_send({ thread, message: "b" });
  const after = ok(await plain.thread_list({}));

  expect(refused).toMatchObject({
    kind: "error",
    error: {
      code: "unsupported",
      details: { reason: "env_not_applied", names: ["HARNESS_TEST_TOKEN"] },
    },
  });
  expect(after.threads.find((row) => row.thread === thread)).toMatchObject({ turns: 1 });
});

test("a send that changes a value the working runner was handed is refused before anything is queued", async () => {
  const first = reach.client({ ...holdSwitches(), HARNESS_TEST_TOKEN: "synthetic-token-one" });
  const created = ok(await first.thread_create({ harness: "echo", prompt: "held" }));
  const { thread } = created.thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const same = await first.thread_send({ thread, message: "same value" });
  const rotated = await reach
    .client({ ...holdSwitches(), HARNESS_TEST_TOKEN: "synthetic-token-two" })
    .thread_send({ thread, message: "new value" });
  const after = ok(await first.thread_list({}));

  expect(same).toMatchObject({ kind: "ok", delivery: "follow_up" });
  expect(rotated).toMatchObject({
    kind: "error",
    error: {
      code: "unsupported",
      details: { reason: "env_changed_while_running", names: ["HARNESS_TEST_TOKEN"] },
    },
  });
  expect(after.threads.find((row) => row.thread === thread)).toMatchObject({ turns: 2 });
});

test("a device send rotating a value its runner holds is refused, also when the device has the new value itself", async () => {
  // The device's CLI starts with the caller's environment, so it has the requested value itself.
  const far = (token: string) =>
    reach.client({ ...holdSwitches(), HARNESS_TEST_TOKEN: token }).device("far-box");
  const created = ok(
    await far("synthetic-token-one").thread_create({ harness: "echo", prompt: "held" }),
  );
  const { thread } = created.thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  for (const token of ["synthetic-token-two", ""]) {
    const rotated = await far(token).thread_send({ thread, message: "new value" });
    expect(rotated).toMatchObject({
      kind: "error",
      error: {
        code: "unsupported",
        details: { reason: "env_changed_while_running", names: ["HARNESS_TEST_TOKEN"] },
      },
    });
  }
}, 60_000);

test("settings made from a caller's env take its HOME, so a core running outside it is not found", () => {
  const runtime = mkdtempSync(join(tmpdir(), "omo-harness-runtime-"));
  try {
    mkdirSync(join(runtime, "herdr-core"));
    writeFileSync(join(runtime, "herdr-core", "default.sock"), "");
    const settings = resolveSettings({
      env: { HOME: rig.base, XDG_RUNTIME_DIR: runtime, PATH: process.env["PATH"] ?? "" },
    });

    expect(settings.home).toBe(rig.base);
    expect(existingHcSocket(settings.env, settings.home)).toBeUndefined();
  } finally {
    rmSync(runtime, { recursive: true, force: true });
  }
});

test("a name already empty here is no name handed over", () => {
  rig.set("FAKE_EMPTY_HERE", "");

  const handed = handedEnv(resolveSettings({ env: { ...process.env } }));

  expect(handed).toEqual({});
});

test("a legal name that is also an Object member is handed over like any other", () => {
  const given = Object.fromEntries([
    ["__proto__", "synthetic"],
    ["toString", "synthetic"],
  ]);

  const handed = handedEnv(resolveSettings({ env: { ...process.env, ...given } }));

  expect(Object.keys(handed).sort()).toEqual(["__proto__", "toString"]);
});

const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { recursive: true })
    .map((name) => join(dir, String(name)))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true);

test("what connect({ env }) hands over, an empty value too, reaches a child on another machine and no file", async () => {
  const secret = `token-${crypto.randomUUID()}`;
  const hash = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
  rig.set("FAKE_EMPTIED", "set here and on the far side");
  const there = reach
    .client({
      FAKE_HC_CLEAN_ENV: "1",
      HARNESS_TEST_TOKEN: secret,
      HC_APP_TOKEN: `hc-${secret}`,
      FAKE_EMPTIED: "",
    })
    .device("far-box");

  const created = ok(
    await there.thread_create({
      harness: "echo",
      prompt: "env-hash HARNESS_TEST_TOKEN HC_APP_TOKEN FAKE_EMPTIED",
    }),
  );
  const read = ok(await there.thread_read({ thread: created.thread.thread, wait_ms: WAIT_MS }));

  const response = `echo: ${hash(secret)} ${hash(`hc-${secret}`)} ${hash("")}`;
  expect(read).toMatchObject({ turn: { status: "success", response } });
  const holding = filesUnder(rig.base).filter((path) =>
    readFileSync(path, "latin1").includes(secret),
  );
  expect(holding).toEqual([]);
}, 60_000);
