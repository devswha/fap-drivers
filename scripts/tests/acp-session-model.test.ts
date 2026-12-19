import { expect, test } from "bun:test";
import type { Json } from "../src/core/disk/files.ts";
import type { ThreadContext } from "../src/driver-kit/contract.ts";
import { StartRefused, type Ask, type Frame } from "../src/driver-kit/specs.ts";
import { readInitialize } from "../src/wire/acp/negotiate.ts";
import { openSession } from "../src/wire/acp/session.ts";

// How a thread's model reaches an ACP agent (plan 5.4, Modes, options, models): through the
// option of category `model` when it lists the model, else through the older `models` object
// when that lists it (session/set_model), and a model neither lists ends the start, naming them.
// agy answers both shapes, its option by base name and its `models` by base name and level.

const OPTION = {
  id: "model",
  category: "model",
  type: "select",
  currentValue: "gemini-4-neon",
  options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }],
};
const MODELS = {
  currentModelId: "gemini-4-neon-high",
  availableModels: [{ modelId: "gemini-4-neon-high" }, { modelId: "gemini-4-neon-low" }],
};

const thread = (model: string): ThreadContext => ({
  thread: "t",
  binary: "agent",
  cwd: "/work",
  model,
  preset: "full-access",
  add_dirs: [],
  extra_args: [],
  env: {},
  hide: [],
});

const opened = async (model: string, answer: Json) => {
  const sent: Frame[] = [];
  const ask: Ask = (make) => {
    const { send } = make(`h${sent.length}`);
    sent.push(send);
    const result = send["method"] === "session/new" ? { sessionId: "s1", ...answer } : {};
    return Promise.resolve({ jsonrpc: "2.0", id: send["id"], result });
  };
  const initialized = readInitialize({ protocolVersion: 1, agentCapabilities: {} });
  const session = await openSession(ask, thread(model), initialized, undefined, "v1");
  const configured = sent.slice(1).map((frame) => [frame["method"], frame["params"]] as const);
  return { session, configured };
};

test("a model the option lists is set through the option", async () => {
  const { configured } = await opened("gemini-4-carbon", {
    configOptions: [OPTION],
    models: MODELS,
  });
  expect(configured).toEqual([
    ["session/set_config_option", { sessionId: "s1", configId: "model", value: "gemini-4-carbon" }],
  ]);
});

test("a model only the older models object lists is set with session/set_model", async () => {
  const { configured } = await opened("gemini-4-neon-low", {
    configOptions: [OPTION],
    models: MODELS,
  });
  expect(configured).toEqual([
    ["session/set_model", { sessionId: "s1", modelId: "gemini-4-neon-low" }],
  ]);
});

test("a model neither lists ends the start and names what the agent offers", async () => {
  const refused = opened("gpt-x", { configOptions: [OPTION], models: MODELS });
  await expect(refused).rejects.toBeInstanceOf(StartRefused);
  await refused.catch((error: unknown) => {
    expect(error).toMatchObject({ kind: "model_not_found" });
    expect(String(error)).toContain("gemini-4-neon-low");
    expect(String(error)).toContain("gemini-4-carbon");
  });
});

test("the model default sets nothing", async () => {
  const { configured } = await opened("default", { configOptions: [OPTION], models: MODELS });
  expect(configured).toEqual([]);
});
