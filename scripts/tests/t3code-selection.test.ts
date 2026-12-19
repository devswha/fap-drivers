import { expect, test } from "bun:test";
import { isRecord, type Json } from "../src/core/files.ts";
import type { Selection } from "../src/drivers/t3code/answers.ts";
import type { Session } from "../src/drivers/t3code/mcp.ts";
import { applySelection, NOT_APPLIED, wanted } from "../src/drivers/t3code/selection.ts";

const HAIKU = {
  id: "anthropic/claude-haiku-5-5",
  options: [{ id: "thinking", values: ["low", "medium", "high", "xhigh", "max"] }],
};
const CAPABILITIES = {
  runtimeMode: "full-access",
  providers: [{ providerInstanceId: "omo", models: [HAIKU], constraints: [] }],
};

// A T3 thread holding `held`; a configure it can resolve (options as a list) replaces it, one it
// cannot falls back to the server's default and still answers a sequence number, as 0.1.13 does.
const thread = (held: Selection, dropsEveryWrite = false) => {
  let current = held;
  const written: Json[] = [];
  const session: Session = {
    version: "0.1.13",
    call: async (tool, args) => {
      if (tool === "orchestrator_capabilities") return CAPABILITIES;
      if (tool !== "t3_thread_configure") throw new Error(`unscripted ${tool}`);
      const asked = args["modelSelection"];
      if (!isRecord(asked))
        return { threadId: "t", modelSelection: current, runtimeMode: "full-access" };
      written.push(asked);
      current =
        !dropsEveryWrite && Array.isArray(asked["options"])
          ? {
              instanceId: String(asked["instanceId"]),
              model: String(asked["model"]),
              options: asked["options"]
                .filter(isRecord)
                .map((each) => ({ id: String(each["id"]), value: each["value"] })),
            }
          : { instanceId: "codex", model: "gpt-6.2-sol" };
      return { sequence: 1 };
    },
  };
  return { session, written };
};

const OMO_LOW: Selection = {
  instanceId: "omo",
  model: "anthropic/claude-haiku-5-5",
  options: [{ id: "thinking", value: "low" }],
};

test("a level is set as T3's list of options, and a thread that holds it already is left alone", async () => {
  const fresh = thread({ instanceId: "omo", model: "anthropic/claude-haiku-5-5" });
  const asked = await wanted(fresh.session, {
    model: "omo/anthropic/claude-haiku-5-5",
    reasoning: "low",
  });
  if (asked === undefined) throw new Error("a named model asks for a selection");

  await applySelection(fresh.session, "t", asked);
  await applySelection(fresh.session, "t", asked);

  expect(asked).toEqual(OMO_LOW);
  expect(fresh.written).toEqual([OMO_LOW]);
});

test("a configure T3 answers but does not hold fails the turn by name, never runs elsewhere", async () => {
  const dropped = thread({ instanceId: "omo", model: "anthropic/claude-fable-5-1" }, true);

  const failed = await applySelection(dropped.session, "t", OMO_LOW).catch(
    (error: unknown) => error,
  );

  expect(failed).toMatchObject({ code: NOT_APPLIED });
  expect(String(failed)).toContain("codex/gpt-6.2-sol");
});

test("T3's own default asks for no selection: a launch leaves it to T3 and a fork keeps what it holds", async () => {
  expect(
    await wanted(thread(OMO_LOW).session, { model: "default", threadId: "t" }),
  ).toBeUndefined();
});

test("a model T3 does not list stays on the thread's provider and carries the level on its option", async () => {
  const live = thread(OMO_LOW);

  expect(
    await wanted(live.session, { model: "some-new-model", reasoning: "high", threadId: "t" }),
  ).toEqual({
    instanceId: "omo",
    model: "some-new-model",
    options: [{ id: "thinking", value: "high" }],
  });
});
