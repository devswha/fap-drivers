import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { systemProcesses, type Processes } from "../src/core/process/group-ending.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { oneshot } from "../src/wire/acp/oneshot.ts";
import { noProcfs } from "./support/ps-gate.ts";
import { safeSignal } from "./support/safe-signal.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// An agent that exits before it answers `initialize` is reported in its own words. Ending its
// group afterwards must never put a refused signal in their place: macOS refuses to signal a
// group whose leader is exiting and not yet reaped (code-yeongyu/fap-drivers#3).

const SAID = "Error: Database is not empty and has no session table";

let rig: Rig;
let agent: string;
beforeEach(() => {
  rig = makeRig();
  agent = join(rig.base, "ends-early.ts");
  writeFileSync(agent, `console.error(${JSON.stringify(SAID)});\nprocess.exit(1);\n`);
});
afterEach(() => {
  rig.dispose();
});

const refusedAsOnMacos = (): Error =>
  Object.assign(new Error("kill() failed: EPERM: Operation not permitted"), {
    code: "EPERM",
    syscall: "kill",
  });

const refusalOf = async (run: Promise<unknown>): Promise<Refusal> => {
  const error = await run.then(
    () => new Error("oneshot answered"),
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof Refusal)) throw error;
  return error;
};

const launch = (script: string) => ({
  argv: [process.execPath, script],
  env: { PATH: process.env["PATH"] ?? "" },
});

test("an agent that ends before initialize is reported in its own words, every time", async () => {
  for (let run = 0; run < 5; run++) {
    const refusal = await refusalOf(oneshot(launch(agent), "v1", rig.base));

    expect(refusal.body.message).toContain(SAID);
    expect(refusal.body.details?.["cleanup_error"]).toBeUndefined();
  }
});

test("an agent that closed its stdin before initialize is still reported in its own words", async () => {
  const closing = join(rig.base, "closes-stdin.sh");
  writeFileSync(closing, `exec 0<&-\necho ${JSON.stringify(SAID)} >&2\nexit 1\n`);
  for (let run = 0; run < 20; run++) {
    const refusal = await refusalOf(
      oneshot(
        { argv: ["/bin/sh", closing], env: { PATH: process.env["PATH"] ?? "" } },
        "v1",
        rig.base,
      ),
    );

    expect(refusal.body.message).toContain(SAID);
  }
});

test("a group that refuses to be ended keeps the agent's error and says why beside it", async () => {
  const refusing: Processes = {
    kill: () => {
      throw refusedAsOnMacos();
    },
    leaderExited: () => Promise.resolve(false),
  };

  const refusal = await refusalOf(
    oneshot(launch(agent), "v1", rig.base, [], { processes: refusing }),
  );

  const { message, details } = refusal.body;
  expect(message).toContain(SAID);
  expect(details?.["reason"]).toBe("agent_ended");
  expect(String(details?.["cleanup_error"])).toContain("EPERM");
});

test("a timeout whose signal is refused ends as a timeout, never as an uncaught throw", async () => {
  const silent = join(rig.base, "silent.ts");
  writeFileSync(silent, "setInterval(() => undefined, 1000);\n");
  // Each signal reaches the group and is then reported refused, so the timer's own signal throws.
  const deliveredThenRefused: Processes = {
    kill: (target, signal) => {
      safeSignal(Math.abs(target), signal, target < 0 ? "group" : "process");
      throw refusedAsOnMacos();
    },
    leaderExited: () => Promise.resolve(false),
  };

  const refusal = await refusalOf(
    oneshot(launch(silent), "v1", rig.base, [], {
      timeout_ms: 200,
      processes: deliveredThenRefused,
    }),
  );

  const { details } = refusal.body;
  expect(details?.["reason"]).toBe("timed_out");
  expect(String(details?.["cleanup_error"])).toContain("EPERM");
});

test("a leader the process table no longer lists has exited, though kill(pid, 0) still answers", async () => {
  // A `ps` that lists nothing, as macOS's does for a leader between its exit and its reaping.
  const bin = join(rig.base, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "ps"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(bin, "ps"), 0o755);
  const saved = { PATH: process.env["PATH"], FAP_DRIVERS_PROC: process.env["FAP_DRIVERS_PROC"] };
  Object.assign(process.env, { PATH: bin, ...noProcfs(rig.base) });
  try {
    expect(await systemProcesses.leaderExited(process.pid)).toBe(true);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("a leader the process table lists has not exited", async () => {
  expect(await systemProcesses.leaderExited(process.pid)).toBe(false);
});
