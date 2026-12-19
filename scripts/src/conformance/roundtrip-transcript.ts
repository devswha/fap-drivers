import { readFileSync } from "node:fs";
import { isRecord, type Json } from "../core/disk/files.ts";

// What the round trip plays (plan 5.8): the agent's side of one conversation on one ACP version.
// `agent_capabilities` is what the agent stand-in answers `initialize` with, `updates` what it
// sends in a turn before its answer, `prompt` the blocks the client stand-in sends, and
// `client_capabilities` what the client declares. The synthetic transcript of each version holds
// every variant, block and capability path of the pinned schema, with a `_meta` at each level.

export type Transcript = {
  readonly version: "v1" | "v2";
  readonly agent_capabilities: Json;
  readonly client_capabilities: Json;
  readonly updates: readonly Json[];
  readonly prompt: readonly Json[];
};

const records = (value: unknown, name: string): Json[] => {
  if (!Array.isArray(value) || !value.every(isRecord))
    throw new TypeError(`a transcript's ${name} must be a list of objects`);
  return value;
};

export const parseTranscript = (value: unknown): Transcript => {
  if (!isRecord(value)) throw new TypeError("a transcript is an object");
  const { version, agent_capabilities, client_capabilities } = value;
  if (version !== "v1" && version !== "v2")
    throw new TypeError("a transcript's version is v1 or v2");
  if (!isRecord(agent_capabilities) || !isRecord(client_capabilities))
    throw new TypeError("a transcript names both sides' capabilities");
  return {
    version,
    agent_capabilities,
    client_capabilities,
    updates: records(value["updates"], "updates"),
    prompt: records(value["prompt"], "prompt"),
  };
};

export const readTranscript = (file: string): Transcript =>
  parseTranscript(JSON.parse(readFileSync(file, "utf8")));
