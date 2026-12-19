import { open, readFile } from "node:fs/promises";
import type { StepRecord } from "../../driver-kit/contract.ts";
import { asNumber, asText, hasCode, isRecord } from "../disk/files.ts";

// The runner's own record of a turn's steps (steps.ndjson in the turn folder): a driver writes a
// step's key before the call that may reach another machine and the typed answer after it, each
// line on disk before the call goes on. A runner that dies between the two leaves the key alone,
// which a new runner asks about again under that key; one that dies before the first wrote
// nothing that could have reached anyone.

/** Appends one record and waits until it is on disk. */
export const appendStep = async (path: string, entry: StepRecord): Promise<void> => {
  const file = await open(path, "a");
  try {
    await file.write(`${JSON.stringify(entry)}\n`);
    await file.datasync();
  } finally {
    await file.close();
  }
};

const parseStep = (line: string): StepRecord | undefined => {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch (error) {
    // A line cut by the runner's death is a step that was never recorded.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (!isRecord(json)) return undefined;
  const step = asText(json["step"]);
  const key = asText(json["key"]);
  if (step === undefined || key === undefined) return undefined;
  if (json["phase"] === "intent") {
    const after = asText(json["after"]);
    const matches = asNumber(json["matches"]);
    const source = asText(json["source"]);
    const reach =
      json["reach"] === "window" || json["reach"] === "messages" ? json["reach"] : undefined;
    return {
      phase: "intent",
      step,
      key,
      ...(after === undefined ? {} : { after }),
      ...(matches === undefined ? {} : { matches }),
      ...(source === undefined ? {} : { source }),
      ...(reach === undefined ? {} : { reach }),
    };
  }
  if (json["phase"] === "answer") return { phase: "answer", step, key, answer: json["answer"] };
  return undefined;
};

/** The records in the order they were written; none when the turn recorded no step. */
export const readSteps = async (path: string): Promise<StepRecord[]> => {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
  return text
    .split("\n")
    .filter((line) => line !== "")
    .flatMap((line) => parseStep(line) ?? []);
};
