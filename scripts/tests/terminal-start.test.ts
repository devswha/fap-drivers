import { expect, test } from "bun:test";
import { afterDialog, startTerminal, type Hc } from "../src/bridges/terminal-start.ts";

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

test("an interactive start never adopts a named worker or interrupts a person's running turn", async () => {
  const { log, hc, pause } = terminal("working", 1);
  expect(await startTerminal("t", ["agy"], "/repo", { hc, pause, interactive: "new" })).toContain(
    "already exists",
  );
  expect(
    await startTerminal("t", ["agy"], "/repo", { hc, pause, interactive: "resume" }),
  ).toContain("working");
  const missing: Hc = () => Promise.resolve({ code: 1, out: "missing" });
  expect(
    await startTerminal("t", ["agy"], "/repo", { hc: missing, pause, interactive: "resume" }),
  ).toContain("cannot find");
  expect(log).toEqual([]);
});

test("an interactive terminal gives the person time to decide without typing or interrupting", async () => {
  const notices: string[] = [];
  let reads = 0;
  const hc: Hc = async (verb) => {
    expect(verb).toBe("get");
    reads += 1;
    const state = reads <= 45 ? "blocked" : "idle";
    return { code: 0, out: JSON.stringify({ status: { state } }) };
  };
  const deps = { hc, pause: () => Promise.resolve(), interactive: "resume" as const };
  expect(await startTerminal("t", ["agy"], "/repo", deps)).toBeUndefined();
  expect(
    await afterDialog(
      "t",
      deps,
      (text) => notices.push(text),
      () => false,
    ),
  ).toBe("idle");
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("hc attach t");
});

test("an interrupted or unanswered dialog stays blocked", async () => {
  const { log, hc, pause } = terminal("blocked", 0);
  for (const stopped of [true, false]) {
    expect(
      await afterDialog(
        "t",
        { hc, pause },
        () => {},
        () => stopped,
      ),
    ).toBe("blocked");
  }
  expect(log).toEqual([]);
});

for (const state of ["working", "error", "unknown", "idle", "done"]) {
  test(`recovered terminal leaving setup in ${state} requires an input-ready status`, async () => {
    const states = ["working", "working", "blocked", "blocked", state];
    const actions: string[] = [];
    const hc: Hc = async (verb = "") => {
      if (verb === "get")
        return { code: 0, out: JSON.stringify({ status: { state: states.shift() } }) };
      actions.push(verb);
      return { code: 0, out: "{}" };
    };
    const failed = await startTerminal("t", ["agent"], "/repo", {
      hc,
      pause: () => Promise.resolve(),
    });
    expect(actions).toEqual(["interrupt", "wait"]);
    expect(states).toEqual([]);
    if (state === "idle" || state === "done") expect(failed).toBeUndefined();
    else expect(failed).toContain(`is ${state}`);
  });
}
