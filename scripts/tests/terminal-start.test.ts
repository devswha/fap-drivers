import { expect, test } from "bun:test";
import { startTerminal, type Hc } from "../src/bridges/terminal-start.ts";

// A stand-in for herdr-core holding one terminal: `get` reports its state, `interrupt` and
// `wait` are logged, and `idleAfter` waits pass before the agent reads idle.
// A `null` state is an agent herdr-core reports no status for, as `hc get` shows it.
const terminal = (initial: string | null, idleAfter: number) => {
  const log: string[] = [];
  let state = initial;
  let waits = 0;
  const hc: Hc = (verb = "") => {
    if (verb === "get") {
      const status = state === null ? null : { state };
      return Promise.resolve({ code: 0, out: JSON.stringify({ status }) });
    }
    log.push(verb);
    if (verb === "wait") {
      waits += 1;
      if (waits >= idleAfter && state === "working") {
        state = "idle";
        log.push("idle");
      }
    }
    return Promise.resolve({ code: 0, out: "{}" });
  };
  return { log, hc, pause: () => Promise.resolve() };
};

test("a terminal a dead runner left working is interrupted, and ready comes only once it is idle", async () => {
  const { log, hc, pause } = terminal("working", 2);

  const failed = await startTerminal("fap-t1", ["agy"], "/repo", { hc, pause });
  log.push("ready");

  expect(failed).toBeUndefined();
  expect(log).toEqual(["interrupt", "wait", "wait", "idle", "ready"]);
});

test("a terminal that is still working after the interrupt is refused, not sent to", async () => {
  const { log, hc, pause } = terminal("working", Number.POSITIVE_INFINITY);

  const failed = await startTerminal("fap-t1", ["agy"], "/repo", { hc, pause });

  expect(failed).toContain("still working");
  expect(log[0]).toBe("interrupt");
  expect(log.filter((verb) => verb === "wait").length).toBeGreaterThan(0);
});

test("an agent herdr-core reports no status for is refused, so no turn waits on it", async () => {
  const { log, hc, pause } = terminal(null, 1);

  const failed = await startTerminal("fap-t1", ["cat"], "/repo", { hc, pause });

  expect(failed).toContain("herdr-core reports no status");
  expect(failed).toContain("cat");
  expect(log).toEqual([]);
});

test("an idle terminal is taken as it is", async () => {
  const { log, hc, pause } = terminal("idle", 1);

  expect(await startTerminal("fap-t1", ["agy"], "/repo", { hc, pause })).toBeUndefined();
  expect(log).toEqual([]);
});
