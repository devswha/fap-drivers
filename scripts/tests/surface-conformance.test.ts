import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  driverFolder,
  runConformance,
  SURFACE_CLAUSES,
  type ClauseResult,
} from "../conformance.ts";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { gone, openBench, type Bench, type BenchSetup } from "../src/conformance/bench.ts";
import { judgeEnd, type EndSeen } from "../src/conformance/output.ts";
import type { DriverFactory } from "../src/driver-kit/contract.ts";
import { parseFacts } from "../src/conformance/protocol.ts";
import { collectedBeforeNext, lost } from "../src/conformance/recovery.ts";
import { launchedFor, pin } from "../src/conformance/surface.ts";
import { reconf, settingsJudged } from "../src/conformance/surface-reconf.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { onSurface } from "../src/driver-kit/surfaces.ts";
import {
  driver,
  driverRestarting,
  driverSharedLucky,
  driverSwitching,
} from "./support/echo-surfaces.ts";

const ECHO_T = join(import.meta.dir, "support", "echo-surfaces.ts");
const FAKE = join(import.meta.dir, "support", "fake-echo.ts");
// Twenty clauses, each starting several runners and harness processes.
const RUN_MS = 300_000;

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-surface-conformance-"));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const run = (name: string, factory: DriverFactory, surface: string): Promise<ClauseResult[]> =>
  runConformance(factory, {
    binary: FAKE,
    state_dir: join(base, "state"),
    env: { FAP_DRIVERS_PATH: driverFolder(ECHO_T, name, join(base, "drivers")) },
    surface,
  });

const verdicts = (results: readonly ClauseResult[], from: readonly string[]) =>
  Object.fromEntries(
    results.filter((result) => from.includes(result.clause)).map((r) => [r.clause, r.verdict]),
  );

test(
  "a surface that claims every feature passes C16 to C20 and fails nothing",
  async () => {
    const results = await run("driver", driver, "live");

    expect(results.filter((result) => result.verdict === "fail")).toEqual([]);
    expect(verdicts(results, SURFACE_CLAUSES)).toEqual({
      "C16-PIN": "pass",
      "C17-APPROVE": "pass",
      "C18-FORK": "pass",
      "C19-ACCOUNT": "pass",
      "C20-RECONF": "pass",
    });
  },
  RUN_MS,
);

test(
  "a surface that claims nothing passes the pin and leaves the other four unclaimed, never passed",
  async () => {
    const results = await run("driver", driver, "print");

    expect(verdicts(results, SURFACE_CLAUSES)).toEqual({
      "C16-PIN": "pass",
      "C17-APPROVE": "not_claimed",
      "C18-FORK": "not_claimed",
      "C19-ACCOUNT": "not_claimed",
      "C20-RECONF": "not_claimed",
    });
  },
  RUN_MS,
);

test(
  "live reconfigure by a restart that resumes the session fails C20",
  async () => {
    const results = await run("driverRestarting", driverRestarting, "live");

    expect(results.filter((result) => result.verdict === "fail").map((r) => r.clause)).toEqual([
      "C20-RECONF",
    ]);
  },
  RUN_MS,
);

const seen: EndSeen = {
  written: true,
  sent: true,
  held_first: false,
  result_first: true,
  held: false,
  exited: false,
  pid_known: true,
  asked: false,
  status: "success",
};

test("a finish query held only after the result was written fails C12", () => {
  expect(judgeEnd({ ...seen, held: true })).toEqual({
    verdict: "fail",
    detail: "the result was written before the harness answered its finish query",
  });
});

test("C12 leaves unclaimed only a live harness that asked nothing after its settled turn", () => {
  expect(judgeEnd(seen).verdict).toBe("not_claimed");
  expect(judgeEnd({ ...seen, asked: true }).verdict).toBe("fail");
  // An unwitnessed prompt or an unknown process is no evidence of a live harness.
  expect(judgeEnd({ ...seen, sent: false }).verdict).toBe("fail");
  expect(judgeEnd({ ...seen, pid_known: false }).verdict).toBe("fail");
  expect(judgeEnd({ ...seen, exited: true }).verdict).toBe("pass");
  expect(judgeEnd({ ...seen, held_first: true, held: true, result_first: false }).verdict).toBe(
    "pass",
  );
  expect(judgeEnd({ ...seen, held_first: true, held: true }).verdict).toBe("fail");
});

// The server makes its socket folder only once released, as a server that starts slowly does.
const LATE_SERVER = [
  "const [release, socket] = process.argv.slice(-2);",
  "const { existsSync, mkdirSync, watch, writeFileSync } = await import('node:fs');",
  "const { dirname } = await import('node:path');",
  "await new Promise((go) => { const w = watch(dirname(release), () => existsSync(release) && (w.close(), go())); if (existsSync(release)) { w.close(); go(); } });",
  "mkdirSync(dirname(socket), { recursive: true });",
  "writeFileSync(socket, '');",
  "setInterval(() => undefined, 1 << 30);",
].join("\n");

test("a bench waits for a server that makes its ready folder late, and stops it", async () => {
  const release = join(base, "release-server");
  const bench = openBench(join(base, "served"), "echo", {
    binary: FAKE,
    state_dir: join(base, "served"),
    server: {
      argv: [process.execPath, "-e", LATE_SERVER, release, "{home}/control/server.sock"],
      env: { SERVER_SOCKET: "{home}/control/server.sock" },
      ready: "{home}/control/server.sock",
    },
  });
  const socket = join(bench.server_home ?? "", "control", "server.sock");
  // The client learns where the server listens, as a real caller's settings tell it.
  expect(bench.client.settings.env["SERVER_SOCKET"]).toBe(socket);
  // A Unix socket path fits the 104 bytes macOS allows.
  expect(Buffer.byteLength(socket)).toBeLessThan(104);
  const pid = bench.server_pid ?? 0;
  writeFileSync(release, "");
  await bench.serving;
  const left = await bench.close();

  expect(left).toBeUndefined();
  expect(existsSync(bench.server_home ?? "")).toBe(false);
  expect(await gone(pid)).toBe(true);
}, 60_000);

test("a bench whose server exits before it is ready fails at once with what the server said", async () => {
  const bench = openBench(join(base, "dead"), "echo", {
    binary: FAKE,
    state_dir: join(base, "dead"),
    server: {
      argv: [process.execPath, "-e", "console.error('cannot bind'); process.exit(7)"],
      ready: "{home}/never.sock",
    },
  });

  const caught = await bench.serving.then(
    () => "ready",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  await bench.close();

  expect(caught).toContain("exited with 7");
  expect(caught).toContain("cannot bind");
}, 60_000);

test("on a shared server C13 fails a cut turn that succeeds without a resume", async () => {
  const made = driverSharedLucky(kit);
  const live = made.surfaces?.find((each) => each.id === "live");
  if (live === undefined) throw new Error("the shared fixture has no live surface");
  const options = {
    binary: FAKE,
    state_dir: join(base, "shared-lost"),
    surface: "live",
    env: {
      FAP_DRIVERS_PATH: driverFolder(ECHO_T, "driverSharedLucky", join(base, "shared-drivers")),
    },
  };
  const benches: Bench[] = [];
  const open = (part: string, setup?: BenchSetup): Bench => {
    const bench = openBench(join(base, "shared-lost", part), made.id, options, setup);
    benches.push(bench);
    return bench;
  };
  try {
    const judged = await lost({ driver: onSurface(made, live), surface: live, bench: open });

    // Everything else holds; only the server's record of collecting the turn is missing.
    expect(judged).toEqual({
      verdict: "fail",
      detail: "the cut turn was not collected through a resume on the server",
    });
  } finally {
    await Promise.all(benches.map((bench) => bench.close()));
  }
}, 120_000);

test("on a shared server C13 fails a resume the server recorded before the cut", async () => {
  const made = driverSharedLucky(kit);
  const live = made.surfaces?.find((each) => each.id === "live");
  if (live === undefined) throw new Error("the shared fixture has no live surface");
  const options = {
    binary: FAKE,
    state_dir: join(base, "early-resume"),
    surface: "live",
    env: {
      FAP_DRIVERS_PATH: driverFolder(ECHO_T, "driverSharedLucky", join(base, "early-drivers")),
    },
  };
  const benches: Bench[] = [];
  // The clause reads a thread's folder only before it kills the runner (its lock, then the
  // session the witness must name); each read makes the bench's server (this process stands in
  // for it) record that session's resume, so the witness lands while the cut runner still lives.
  const open = (part: string, setup?: BenchSetup): Bench => {
    const root = join(base, "early-resume", part);
    const bench = openBench(root, made.id, options, setup);
    benches.push(bench);
    return {
      ...bench,
      server_pid: process.pid,
      dir: (thread) => {
        const dir = bench.dir(thread);
        const session = join(dir, "session.json");
        if (existsSync(session)) {
          const id: unknown = JSON.parse(readFileSync(session, "utf8")).id;
          const witness = { pid: process.pid, kind: "resume", session: id };
          appendFileSync(join(root, "facts.ndjson"), `${JSON.stringify(witness)}\n`);
        }
        return dir;
      },
    };
  };
  try {
    const judged = await lost({ driver: onSurface(made, live), surface: live, bench: open });

    expect(judged).toEqual({
      verdict: "fail",
      detail: "the cut turn was not collected through a resume on the server",
    });
  } finally {
    await Promise.all(benches.map((bench) => bench.close()));
  }
}, 120_000);

test("C13 counts the server's collection only between the cut and the next prompt", () => {
  const at = { cutAt: 1, next: "after", session: "s1", server: 99 };
  const prompt = { pid: 99, kind: "stdin" as const, text: "after lost" };
  const resume = { pid: 99, kind: "resume" as const, session: "s1" };
  const before = { pid: 99, kind: "stdin" as const, text: "lost" };

  expect(collectedBeforeNext([before, resume, prompt], at)).toBe(true);
  expect(collectedBeforeNext([before, prompt, resume], at)).toBe(false);
  expect(collectedBeforeNext([resume, before, prompt], at)).toBe(false);
  expect(collectedBeforeNext([before, { ...resume, pid: 98 }, prompt], at)).toBe(false);
  expect(collectedBeforeNext([before, { ...resume, session: "s2" }, prompt], at)).toBe(false);
});

test("C16 fails a surface whose resumed runner runs another surface", async () => {
  const made = driverSwitching(kit);
  const live = made.surfaces?.find((each) => each.id === "live");
  if (live === undefined) throw new Error("the switching fixture has no live surface");
  const options = {
    binary: FAKE,
    state_dir: join(base, "switching"),
    surface: "live",
    env: {
      FAP_DRIVERS_PATH: driverFolder(ECHO_T, "driverSwitching", join(base, "switching-drivers")),
    },
  };
  const benches: Bench[] = [];
  const open = (part: string, setup?: BenchSetup): Bench => {
    const bench = openBench(join(base, "switching", part), made.id, options, setup);
    benches.push(bench);
    return bench;
  };
  try {
    const judged = await pin({
      driver: onSurface(made, live),
      surface: live,
      legacy: "print",
      bench: open,
    });

    expect(judged).toEqual({
      verdict: "fail",
      detail: "the runners ran live, print, not live each time",
    });
  } finally {
    await Promise.all(benches.map((bench) => bench.close()));
  }
}, 120_000);

test("C16 counts only the launch each prompt's own process recorded, and a malformed surface", () => {
  const launch = (pid: number, surface?: unknown) =>
    JSON.stringify({ pid, kind: "launch", argv: [], env_keys: [], session_env: [], surface });
  const prompt = (pid: number, text: string) => JSON.stringify({ pid, kind: "stdin", text });
  const ran = (...lines: string[]) =>
    launchedFor(parseFacts(lines.join("\n")), ["pin one", "pin two"], "print");

  expect(
    ran(launch(1, "live"), prompt(1, "pin one"), launch(2, "live"), prompt(2, "pin two")),
  ).toEqual(["live", "live"]);
  // The first runner's launch twice, the resumed runner's never: the second prompt has none.
  expect(
    ran(launch(1, "live"), launch(1, "live"), prompt(1, "pin one"), prompt(2, "pin two")),
  ).toEqual(["live", "no launch"]);
  // Only an absent field is the legacy surface; an explicit null is no surface at all.
  expect(ran(launch(1), prompt(1, "pin one"), launch(2), prompt(2, "pin two"))).toEqual([
    "print",
    "print",
  ]);
  expect(ran(launch(1, null), prompt(1, "pin one"), launch(2, null), prompt(2, "pin two"))).toEqual(
    ["null", "null"],
  );
});

test("C16 takes a prompt's launch from the pid that read it, whether recorded before or after", () => {
  const launch = (pid: number, surface: string) =>
    JSON.stringify({ pid, kind: "launch", argv: [], env_keys: [], session_env: [], surface });
  const prompt = (pid: number, text: string) => JSON.stringify({ pid, kind: "stdin", text });
  const ran = (...lines: string[]) =>
    launchedFor(parseFacts(lines.join("\n")), ["pin one", "pin two"], "print");

  expect(
    ran(prompt(1, "pin one"), launch(1, "live"), prompt(2, "pin two"), launch(2, "live")),
  ).toEqual(["live", "live"]);
  // Another process's launch never stands in for the one that read the prompt.
  expect(
    ran(prompt(1, "pin one"), launch(1, "live"), launch(3, "live"), prompt(2, "pin two")),
  ).toEqual(["live", "no launch"]);
});

test("C20 fails a live reconfigure offered with fewer than two distinct levels", async () => {
  const made = driver(kit);
  const judged = await reconf({
    driver: {
      ...made,
      capabilities: { ...made.capabilities, live_reconfigure: true, reasoning: ["low", "low"] },
    },
    bench: () => {
      throw new Error("a surface with one level must fail before any bench");
    },
  });

  expect(judged).toEqual({
    verdict: "fail",
    detail: "live_reconfigure is claimed with fewer than two distinct reasoning levels",
  });
});

test("a bench whose server cannot start throws at once and leaves no short home behind", () => {
  // The server's path names its own home, so the refusal says which home this bench made.
  const open = () =>
    openBench(join(base, "unstartable"), "echo", {
      binary: FAKE,
      state_dir: join(base, "unstartable"),
      server: { argv: ["{home}/no-such-server"], ready: "{home}/never.sock" },
    });

  let refused = "";
  try {
    open();
  } catch (error) {
    refused = String(error);
  }
  const home = /\/tmp\/kit-[^/"]+/.exec(refused)?.[0];
  expect(home).toBeDefined();
  expect(existsSync(home ?? "/")).toBe(false);
});

test("C20 fails equal levels and a missing settings record for either turn", () => {
  const at = { one: "p1", two: "p2", from: "low", to: "high", model: "m2" };
  const prompt = (text: string) => ({ pid: 7, kind: "stdin" as const, text });
  const ran = (model: string, reasoning: string) => ({
    pid: 7,
    kind: "settings" as const,
    model,
    reasoning,
  });
  const failed = (facts: Parameters<typeof settingsJudged>[0]) =>
    settingsJudged(facts, at)
      .filter(([holds]) => !holds)
      .map(([, why]) => why);

  expect(failed([prompt("p1"), ran("m1", "low"), prompt("p2"), ran("m2", "high")])).toEqual([]);
  expect(failed([prompt("p1"), ran("m1", "low"), prompt("p2"), ran("m2", "low")])).toEqual([
    "the second turn ran level low, not high",
  ]);
  expect(failed([prompt("p1"), prompt("p2"), ran("m2", "high")])).toContain(
    "the harness recorded no settings for each turn",
  );
  expect(failed([prompt("p1"), ran("m1", "low"), prompt("p2")])).toContain(
    "the harness recorded no settings for each turn",
  );
});
