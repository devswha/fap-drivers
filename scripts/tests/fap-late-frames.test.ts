import { expect, test } from "bun:test";
import type { HarnessEvent, ThreadContext } from "../src/driver-kit/contract.ts";
import type { FapSpec } from "../src/driver-kit/fap-spec.ts";
import { fapDriver } from "../src/driver-kit/fap.ts";
import { kit } from "../src/driver-kit/kit.ts";
import type { Frame } from "../src/driver-kit/specs.ts";
import { ioFor, scriptedChild } from "./support/scripted-rpc.ts";

// One agent process serves three turns. Each turn's script starts with a leftover of the turn
// before: t0002's comes after its ack and names t0001, t0003's comes before its ack and names no
// turn. Neither may end or fill the turn it lands in.

const SPEC: FapSpec = { fap: 1, id: "late", label: "Late", wire: "fap", command: ["late-agent"] };

const THREAD: ThreadContext = {
  thread: "t",
  binary: "/opt/late-agent",
  cwd: "/",
  model: "m",
  preset: "full-access",
  add_dirs: [],
  extra_args: [],
  env: {},
  hide: [],
};

const script = (turn: unknown, ack: Frame): readonly Frame[] => {
  switch (turn) {
    case "t0001":
      return [ack, { type: "assistant", text: "one" }, { type: "turn_ended", status: "success" }];
    case "t0002":
      return [
        ack,
        { type: "assistant", text: "STALE", turn_id: "t0001" },
        { type: "turn_ended", status: "success", response: "STALE", turn_id: "t0001" },
        { type: "assistant", text: "two", turn_id: "t0002" },
        { type: "turn_ended", status: "success", turn_id: "t0002" },
      ];
    default:
      return [
        { type: "turn_ended", status: "success", response: "EARLY" },
        ack,
        { type: "assistant", text: "three" },
        { type: "turn_ended", status: "success" },
      ];
  }
};

test("a late frame of the turn before neither fills nor ends the next turn", async () => {
  const { handle } = scriptedChild((frame, out) => {
    if (frame["type"] === "hello") out({ type: "ready", id: frame["id"] });
    if (frame["type"] !== "prompt") return;
    const ack = { type: "ack", id: frame["id"], status: "active" };
    for (const next of script(frame["turn_id"], ack)) out(next);
  });
  const events: HarnessEvent[] = [];
  const io = ioFor(handle, events);
  const conversation = fapDriver(SPEC, kit).open(THREAD);

  const outcomes = [];
  for (const turn_id of ["t0001", "t0002", "t0003"]) {
    outcomes.push(await conversation.run({ turn_id, message: turn_id, model: "m" }, io));
  }
  await conversation.close();

  expect(outcomes.map((outcome) => [outcome.status, outcome.response])).toEqual([
    ["success", "one"],
    ["success", "two"],
    ["success", "three"],
  ]);
});

for (const resume of [false, true]) {
  test(`replacement FAP child ${resume ? "resumes without duplicating" : "receives"} parent context`, async () => {
    const messages: unknown[] = [];
    const child = () =>
      scriptedChild((frame, out) => {
        if (frame["type"] === "hello") out({ type: "ready", id: frame["id"] });
        if (frame["type"] !== "prompt") return;
        messages.push(frame["message"]);
        out({ type: "ack", id: frame["id"], status: "active" });
        if (resume) out({ type: "session", id: "saved" });
        out({ type: "turn_ended", status: "success", response: "ok" });
      });
    const conversation = fapDriver({ ...SPEC, resume }, kit).open({ ...THREAD, context: "parent" });
    try {
      for (const model of ["one", "two"]) {
        const io = ioFor(child().handle, []);
        for (const message of ["first", "more"]) {
          const result = await conversation.run(
            { turn_id: `${model}-${message}`, message, model },
            io,
          );
          expect(result.status).toBe("success");
        }
      }
    } finally {
      await conversation.close();
    }
    expect(messages).toEqual([
      "parent\n\nfirst",
      "more",
      resume ? "first" : "parent\n\nfirst",
      "more",
    ]);
  });
}

for (const wire of ["terminal", "fap"] as const) {
  test(`only a bundled terminal attests to a pre-send interruption (${wire})`, async () => {
    const messages: unknown[] = [];
    const { handle } = scriptedChild((frame, out) => {
      if (frame["type"] === "hello") out({ type: "ready", id: frame["id"] });
      if (frame["type"] !== "prompt") return;
      messages.push(frame["message"]);
      out({ type: "ack", id: frame["id"], status: "active" });
      if (messages.length === 1)
        out({ type: "turn_ended", status: "interrupted", undispatched: true });
      else out({ type: "turn_ended", status: "success", response: "ok" });
    });
    const conversation = fapDriver({ ...SPEC, wire }, kit).open({ ...THREAD, context: "parent" });
    try {
      for (const message of ["first", "second", "third"]) {
        await conversation.run({ turn_id: message, message, model: "m" }, ioFor(handle, []));
      }
    } finally {
      await conversation.close();
    }
    expect(messages).toEqual([
      "parent\n\nfirst",
      wire === "terminal" ? "parent\n\nsecond" : "second",
      "third",
    ]);
  });
}
