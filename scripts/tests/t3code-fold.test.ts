import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HarnessEvent } from "../src/driver-kit/contract.ts";
import { isRecord, type Json } from "../src/core/disk/files.ts";
import type { Capabilities } from "../src/drivers/t3code/answers.ts";
import {
  levelsOf,
  listModels,
  presetsFor,
  selectionOf,
  splitModel,
} from "../src/drivers/t3code/catalog.ts";
import { FOLDED, foldItem, itemOf, type Folded } from "../src/drivers/t3code/fold.ts";
import { outcome, reduce, type T3Turn } from "../src/drivers/t3code/spec.ts";

const recorded = (name: string): Json[] =>
  readFileSync(join(import.meta.dir, "fixtures", "wire", `t3code-${name}.ndjson`), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord);

const activityOf = (call: Json | undefined): Json[] => {
  const result = isRecord(call?.["result"]) ? call["result"] : {};
  return Array.isArray(result["items"]) ? result["items"].filter(isRecord) : [];
};

const fold = (
  items: readonly Json[],
): { readonly state: Folded; readonly events: HarnessEvent[] } => {
  let state = FOLDED;
  const events: HarnessEvent[] = [];
  for (const raw of items) {
    const item = itemOf(raw);
    if (item === undefined) continue;
    const [next, said] = foldItem(state, item);
    state = next;
    events.push(...said);
  }
  return { state, events };
};

test("the recorded first run folds into its answer, its thinking, its tools and its plan", () => {
  const basic = recorded("basic");
  const activity = activityOf(
    basic.find(
      (call) =>
        call["tool"] === "t3_thread_read" &&
        isRecord(call["arguments"]) &&
        call["arguments"]["view"] === "activity",
    ),
  );

  const { state, events } = fold(activity);

  expect(state.messages).toEqual(["pong", "pong"]);
  expect(events.map((event) => event.type)).toEqual([
    "tool_start",
    "tool_end",
    "thinking",
    "tool_start",
    "tool_end",
    "vocabulary",
    "text",
    "tool_start",
    "tool_end",
    "text",
  ]);
  expect(
    events.find((event) => event.type === "tool_start" && event.name === "todo"),
  ).toBeDefined();
  expect(events.find((event) => event.type === "vocabulary")).toMatchObject({
    event: {
      kind: "plan",
      entries: [{ content: "Answer the ping with exactly pong", status: "completed" }],
    },
  });
});

test("a tool still running is started once, and ended once when it settles", () => {
  const running = {
    itemId: "i1",
    type: "command_execution",
    status: "running",
    title: null,
    text: "$ sleep 40",
  };
  const [state, first] = foldItem(FOLDED, running);
  const [again] = foldItem(state, running);
  const [done, last] = foldItem(again, { ...running, status: "completed", text: "$ sleep 40\nok" });
  const [, repeat] = foldItem(done, { ...running, status: "completed", text: "$ sleep 40\nok" });

  expect(first).toEqual([
    { type: "tool_start", id: "i1", name: "shell", input: { command: "sleep 40" } },
  ]);
  expect(last).toEqual([{ type: "tool_end", id: "i1", output: "ok", failed: false }]);
  expect(repeat).toEqual([]);
});

const turn: T3Turn = { request: "q", thread_id: "t", run_id: "r", fold: FOLDED, has_output: false };

test("an approval left waiting ends the turn with a named error that links the thread", () => {
  const [waiting] = reduce(turn, {
    method: "t3/approval",
    params: { runId: "r", link: "https://app.t3.codes/threads/ENV/t" },
  });
  const [other] = reduce(turn, { method: "t3/approval", params: { runId: "another" } });

  expect(outcome(waiting, false)).toMatchObject({
    status: "error",
    error_kind: "t3_approval_required",
  });
  expect(outcome(waiting, false).error).toContain("https://app.t3.codes/threads/ENV/t");
  expect(other.end).toBeUndefined();
});

test("a failed run carries T3's own error text; structured output is the run's output", () => {
  const failed = fold([
    {
      itemId: "e",
      type: "error",
      status: "completed",
      text: "provider_unavailable: down",
      runId: "r",
    },
  ]);
  const [ended] = reduce(
    { ...turn, fold: failed.state },
    { method: "t3/settled", params: { runId: "r", status: "failed" } },
  );
  const [answered] = reduce(turn, {
    method: "t3/settled",
    params: { runId: "r", status: "completed", output: { ok: true } },
  });

  expect(outcome(ended, false)).toMatchObject({
    status: "error",
    error: "provider_unavailable: down",
  });
  expect(outcome(answered, true)).toMatchObject({
    status: "success",
    structured_output: { ok: true },
  });
  expect(outcome({ ...answered, has_output: false }, true).status).toBe("error");
});

const capabilities = (): Capabilities => {
  const result = recorded("capabilities")[0]?.["result"];
  if (!isRecord(result) || !Array.isArray(result["providers"]))
    throw new Error("no recorded capabilities");
  return {
    runtimeMode: "full-access",
    providers: result["providers"].filter(isRecord).map((each) => ({
      providerInstanceId: String(each["providerInstanceId"]),
      models: Array.isArray(each["models"])
        ? each["models"].filter(isRecord).map((model) => ({
            id: String(model["id"]),
            options: Array.isArray(model["options"])
              ? model["options"].filter(isRecord).map((option) => ({
                  id: String(option["id"]),
                  values: Array.isArray(option["values"]) ? option["values"] : [],
                }))
              : [],
          }))
        : [],
      ...(Array.isArray(each["runtimeModes"])
        ? { runtimeModes: each["runtimeModes"].map(String) }
        : {}),
      constraints: Array.isArray(each["constraints"]) ? each["constraints"].map(String) : [],
    })),
  };
};

test("models are provider/model, levels come from the model's own option, presets from its runtime modes", () => {
  const { providers } = capabilities();
  const models = listModels(providers);
  const claude = providers.find((each) => each.providerInstanceId === "claudeAgent");
  const model = claude?.models.find((each) => each.id === "claude-haiku-5-5");
  if (claude === undefined || model === undefined)
    throw new Error("the recording lists no claude-haiku-5-5");

  expect(models.some((each) => each.id === "claudeAgent/claude-haiku-5-5")).toBe(true);
  expect(models.every((each) => !each.id.startsWith("cursor/"))).toBe(true);
  expect(levelsOf(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(selectionOf({ provider: claude, model }, "high")).toEqual({
    instanceId: "claudeAgent",
    model: "claude-haiku-5-5",
    options: [{ id: "effort", value: "high" }],
  });
  expect(splitModel("omo/anthropic/claude-haiku-5-5")).toEqual({
    instanceId: "omo",
    model: "anthropic/claude-haiku-5-5",
  });
  // A sign-in held to auto takes no full-access, and this provider lists no auto: only read-only is left.
  expect(
    presetsFor({ ...claude, runtimeModes: ["approval-required", "full-access"] }, "auto"),
  ).toEqual(["read-only"]);
  expect(presetsFor(claude, "full-access")).toEqual([
    "full-access",
    "auto",
    "accept-edits",
    "read-only",
  ]);
});
