import { readFileSync } from "node:fs";
import { hasCode, isRecord } from "../../core/disk/files.ts";
import { configPath } from "../../core/env-secrets/folders.ts";

export type CodexDefaults = {
  readonly model: string;
  readonly provider?: string;
};

export const defaults: CodexDefaults = { model: "gpt-6-astra" };

// Only reference providers defined by Codex. Never read credentials or arbitrary flags here.
export const codexDefaults = (home: string): CodexDefaults => {
  const path = configPath(home, "codex.json");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return defaults;
    throw error;
  }
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    throw new Error(`${path} must contain valid JSON`);
  }
  if (
    !isRecord(config) ||
    Object.keys(config).some((key) => key !== "default_model" && key !== "model_provider")
  )
    throw new Error(`${path} accepts only default_model and model_provider`);
  const model = config["default_model"] === undefined ? defaults.model : config["default_model"];
  const provider = config["model_provider"];
  if (typeof model !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_./:+-]*$/.test(model))
    throw new Error(`Invalid default_model in ${path}`);
  if (provider === undefined) return { model };
  if (typeof provider !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(provider))
    throw new Error(`Invalid model_provider in ${path}`);
  return { model, provider };
};

export const providerArgs = (provider?: string): string[] =>
  provider === undefined ? [] : ["-c", `model_provider=${JSON.stringify(provider)}`];
