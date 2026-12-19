import { expect, test } from "bun:test";
import type { SteerOffer } from "../src/driver-kit/contract.ts";
import { scriptedChild } from "./support/scripted-rpc.ts";
import {
  THREAD,
  TURN,
  input,
  open,
  reply,
  note,
  answered,
  completed,
  opening,
  ioWith,
  methodsSent,
} from "./support/fake-codex-app-child.ts";

// What a dead runner left: the reply that named its turn.
const claimed = {
  lines: [JSON.stringify({ id: "old", result: { turn: { id: TURN } } })],
  stderr: "",
  steps: [],
};

test("the claimed turn is looked for on every page of the turn list", async () => {
  const child = scriptedChild((frame, out) => {
    if (opening(frame, out)) return;
    if (frame["method"] !== "thread/turns/list") return;
    const params = frame["params"];
    const later = typeof params === "object" && params !== null && "cursor" in params;
    const done = {
      id: TURN,
      status: "completed",
      items: [{ type: "agentMessage", id: "m1", text: "old answer", phase: "final_answer" }],
    };
    out(
      reply(
        frame,
        later
          ? { data: [done], nextCursor: null }
          : { data: [{ id: "newer", status: "completed", items: [] }], nextCursor: "c1" },
      ),
    );
  });

  const outcome = await open({ kind: "own" }, THREAD).recover?.(
    input,
    ioWith(child, { recorded: async () => claimed }),
  );

  expect(outcome).toMatchObject({ status: "success", response: "old answer" });
});

test("a steer sent while a recovered turn is followed reaches that turn", async () => {
  const offered = Promise.withResolvers<"applied" | "refused">();
  const offer: SteerOffer = {
    id: "s1",
    text: "also this",
    ack: () => offered.resolve("applied"),
    refuse: () => offered.resolve("refused"),
    unknown: () => offered.resolve("refused"),
  };
  const listed = Promise.withResolvers<void>();
  const child = scriptedChild((frame, out) => {
    if (opening(frame, out)) return;
    if (frame["method"] === "thread/turns/list") {
      out(
        reply(frame, { data: [{ id: TURN, status: "inProgress", items: [] }], nextCursor: null }),
      );
      listed.resolve();
    }
    if (frame["method"] === "turn/steer") {
      out(reply(frame, { turnId: TURN }));
      out(answered("steered"));
      out(completed("completed"));
    }
  });
  const steers = (async function* () {
    await listed.promise;
    yield offer;
  })();

  const outcome = await open({ kind: "attach", socket: "/s" }, THREAD).recover?.(
    input,
    ioWith(child, { recorded: async () => claimed, steers }),
  );

  expect(await offered.promise).toBe("applied");
  expect(child.sent.find((frame) => frame["method"] === "turn/steer")?.["params"]).toMatchObject({
    expectedTurnId: TURN,
  });
  expect(outcome).toMatchObject({ status: "success", response: "steered" });
});

test("a recovered turn is the one codex's reply named, not another turn started on the shared thread", async () => {
  const theirs = note("turn/started", {
    turn: { id: "other-turn", status: "inProgress", items: [] },
  });
  const recorded = {
    lines: [JSON.stringify(theirs), claimed.lines[0] ?? ""],
    stderr: "",
    steps: [],
  };
  const done = (id: string, text: string) => ({
    id,
    status: "completed",
    items: [{ type: "agentMessage", id: `m-${id}`, text, phase: "final_answer" }],
  });
  const child = scriptedChild((frame, out) => {
    if (opening(frame, out)) return;
    if (frame["method"] === "thread/turns/list") {
      out(
        reply(frame, {
          data: [done("other-turn", "theirs"), done(TURN, "mine")],
          nextCursor: null,
        }),
      );
    }
  });

  const outcome = await open({ kind: "attach", socket: "/s" }, THREAD).recover?.(
    input,
    ioWith(child, { recorded: async () => recorded }),
  );

  expect(outcome).toMatchObject({ status: "success", response: "mine" });
});

test("a turn that ends right after the server lists it running is collected with its answer", async () => {
  const child = scriptedChild((frame, out) => {
    if (opening(frame, out)) return;
    if (frame["method"] === "thread/turns/list") {
      out(
        reply(frame, { data: [{ id: TURN, status: "inProgress", items: [] }], nextCursor: null }),
      );
      out(answered("recovered answer"));
      out(completed("completed"));
    }
  });

  const outcome = await open({ kind: "attach", socket: "/s" }, THREAD).recover?.(
    input,
    ioWith(child, { recorded: async () => claimed }),
  );

  expect(outcome).toMatchObject({ status: "success", response: "recovered answer" });
});

test("a turn no reply of this runner named is lost, whatever another client started", async () => {
  const theirs = note("turn/started", {
    turn: { id: "other-turn", status: "inProgress", items: [] },
  });
  // The server would hand back the other client's finished turn, were it asked.
  const child = scriptedChild((frame, out) => {
    if (opening(frame, out)) return;
    if (frame["method"] === "thread/turns/list") {
      const done = {
        id: "other-turn",
        status: "completed",
        items: [{ type: "agentMessage", id: "m", text: "not mine", phase: "final_answer" }],
      };
      out(reply(frame, { data: [done], nextCursor: null }));
    }
  });

  const outcome = await open({ kind: "attach", socket: "/s" }, THREAD).recover?.(
    input,
    ioWith(child, {
      recorded: async () => ({ lines: [JSON.stringify(theirs)], stderr: "", steps: [] }),
    }),
  );

  expect(outcome).toBeUndefined();
  expect(methodsSent(child)).not.toContain("thread/turns/list");
});
