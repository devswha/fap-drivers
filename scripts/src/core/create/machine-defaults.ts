import { readFile } from "node:fs/promises";
import { hasCode, isRecord } from "../disk/files.ts";
import { configPath } from "../env-secrets/folders.ts";
import { Refusal } from "../primitives/result.ts";

type Defaults = { readonly skills?: readonly string[]; readonly preamble?: string };
const fields = ["skills", "preamble", "harnesses", "exclude_harnesses"];
const skipped = ["omo", "omo-compatible"];

/** Only called on the thread's host, for a create that will actually send a prompt. */
export const machineDefaults = async (home: string, harness: string): Promise<Defaults> => {
  const path = configPath(home, "defaults.json");
  const invalid = (message: string) =>
    new Refusal("invalid_arguments", `${path}: ${message}`, {
      next_action: "Fix defaults.json or pass defaults: false.",
    });
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return {};
    throw invalid("cannot read configuration");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw invalid("expected valid JSON");
  }
  if (!isRecord(json) || Object.keys(json).some((key) => !fields.includes(key)))
    throw invalid(`expected an object with only ${fields.join(", ")}`);
  const names = (field: string): string[] | undefined => {
    const value = json[field];
    if (value === undefined) return undefined;
    if (
      !Array.isArray(value) ||
      !value.every((v): v is string => typeof v === "string" && v.trim() !== "")
    )
      throw invalid(`${field} must be an array of nonempty names`);
    return [...new Set(value)];
  };
  const skills = names("skills");
  const include = names("harnesses");
  const exclude = names("exclude_harnesses");
  const preamble = json["preamble"];
  if (preamble !== undefined && (typeof preamble !== "string" || preamble.trim() === ""))
    throw invalid("preamble must be nonempty text");
  if (!(include?.includes(harness) ?? !skipped.includes(harness)) || exclude?.includes(harness))
    return {};
  return { ...(skills?.length && { skills }), ...(preamble !== undefined && { preamble }) };
};
