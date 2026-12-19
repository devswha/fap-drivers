import { expect, test } from "bun:test";
import type { Control, Settlement } from "../src/core/requests/controls.ts";
import type { Frame } from "../src/driver-kit/specs.ts";
import { entityCanceller } from "../src/wire/acp/entity.ts";

// fap#11 decision 6: one subagent is cancelled only while the agent offers it, and the offer can
// change while the child lives.

const update = (body: Frame): Frame => ({
  jsonrpc: "2.0",
  method: "session/update",
  params: { sessionId: "parent", update: body },
});

const fixture = (frames: readonly Frame[]) => {
  const sent: Frame[] = [];
  const canceller = entityCanceller({
    ask: () => Promise.reject(new Error("no request expected")),
    notify: (frame) => sent.push(frame),
  });
  for (const frame of frames) canceller.observe(frame);
  const cancel = async () => {
    let settled: Settlement | undefined;
    const control: Control = {
      id: "c",
      kind: "cancel_entity",
      entity: "subagent",
      entity_id: "child",
      settle: (settlement) => {
        settled = settlement;
        return Promise.resolve(true);
      },
    };
    await canceller.serve(
      (async function* () {
        yield control;
      })(),
    );
    return settled;
  };
  return { cancel, sent, canceller };
};

const cancelling = async (frames: readonly Frame[]) => {
  const { cancel, sent } = fixture(frames);
  return { settled: await cancel(), sent };
};

const announced = (capabilities?: Frame) =>
  update({
    sessionUpdate: "subagent_update",
    sessionId: "child",
    ...(capabilities === undefined ? {} : { capabilities }),
  });

test("a subagent that offers cancel gets session/cancel; one that withdrew it, or never had it, is refused", async () => {
  const offered = await cancelling([announced({ cancel: {} })]);
  const withdrawn = await cancelling([announced({ cancel: {} }), announced({ cancel: null })]);
  const never = await cancelling([announced()]);
  const unknown = await cancelling([]);
  expect({
    offered: [offered.settled?.ok, offered.sent.map((frame) => frame["params"])],
    withdrawn: [withdrawn.settled?.ok, withdrawn.sent.length],
    never: never.settled?.ok === false && never.settled.code,
    unknown: unknown.settled?.ok === false && unknown.settled.code,
  }).toEqual({
    offered: [true, [{ sessionId: "child" }]],
    withdrawn: [false, 0],
    never: "unsupported",
    unknown: "not_found",
  });
});

test("cancelActiveChildren cancels active cancellable subagents only", () => {
  const sent: Frame[] = [];
  const canceller = entityCanceller({
    ask: () => Promise.reject(new Error("no request expected")),
    notify: (frame) => sent.push(frame),
  });
  const frames: Frame[] = [
    update({
      sessionUpdate: "subagent_update",
      sessionId: "active-cancellable",
      state: { state: "running" },
      capabilities: { cancel: {} },
    }),
    update({
      sessionUpdate: "subagent_update",
      sessionId: "active-uncancellable",
      state: { state: "running" },
    }),
    update({
      sessionUpdate: "subagent_update",
      sessionId: "withdrawn-cancel",
      state: { state: "running" },
      capabilities: { cancel: {} },
    }),
    update({
      sessionUpdate: "subagent_update",
      sessionId: "withdrawn-cancel",
      capabilities: { cancel: null },
    }),
    update({
      sessionUpdate: "subagent_update",
      sessionId: "finished-idle",
      state: { state: "running" },
      capabilities: { cancel: {} },
    }),
    update({
      sessionUpdate: "subagent_update",
      sessionId: "finished-idle",
      state: { state: "idle" },
    }),
    update({
      sessionUpdate: "subagent_update",
      sessionId: "v2-completed",
      state: { state: "running" },
      capabilities: { cancel: {} },
    }),
    {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "v2-completed",
        update: { sessionUpdate: "state_update", state: "completed" },
      },
    },
  ];
  for (const frame of frames) canceller.observe(frame);

  canceller.cancelActiveChildren();
  expect(sent.map((frame) => frame["params"])).toEqual([{ sessionId: "active-cancellable" }]);

  // Calling a second time sends nothing because the cancelled child is no longer active.
  canceller.cancelActiveChildren();
  expect(sent).toHaveLength(1);
});

const childState = (state: string): Frame => ({
  method: "session/update",
  params: { sessionId: "child", update: { sessionUpdate: "state_update", state } },
});
const inactive = { ok: false, code: "not_found", reason: "entity_inactive" };

for (const state of ["idle", "completed", "failed", "cancelled"]) {
  test(`a retained cancel offer does not reactivate a child in state ${state}`, async () => {
    for (const ending of [
      update({ sessionUpdate: "subagent_update", sessionId: "child", state: { state } }),
      childState(state),
    ]) {
      const { cancel, sent, canceller } = fixture([announced({ cancel: {} }), ending, announced()]);
      expect(await cancel()).toMatchObject(inactive);
      expect(sent).toHaveLength(0);
      canceller.observe(childState("running"));
      expect(await cancel()).toMatchObject({ ok: true });
      expect(sent.map((frame) => frame["params"])).toEqual([{ sessionId: "child" }]);
    }
  });
}

for (const parentFirst of [true, false]) {
  test(`child and parent controls share one cancellation (parent first: ${parentFirst})`, async () => {
    const { cancel, sent, canceller } = fixture([announced({ cancel: {} })]);
    if (parentFirst) canceller.cancelActiveChildren();
    else expect(await cancel()).toMatchObject({ ok: true });
    canceller.cancelActiveChildren();
    expect(await cancel()).toMatchObject(inactive);
    expect(sent).toHaveLength(1);
  });
}
