import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync } from "node:fs";
import { appendFile, writeFile } from "node:fs/promises";
import type { SessionRef } from "../../driver-kit/contract.ts";
import { HIDDEN, handedIn } from "./redact.ts";
import { handedValuesFor } from "./secret-parts.ts";
import { Refusal } from "../primitives/result.ts";

type Handed = Readonly<Record<string, string>>;
type Scope = { readonly handed: Handed; readonly secrets: ReadonlySet<string> };
const scope = new AsyncLocalStorage<Scope>();
export const withPublication = <T>(
  handed: Handed,
  run: () => T,
  secrets: ReadonlySet<string> = new Set(),
): T => scope.run({ handed, secrets }, run);

// Inspect individual fields: serializing first both invents matches between fields and misses
// escaped data. SDK record keys describe the format, whereas caller-provided schema keys are data.
export const contentNames = (
  handed: Handed,
  value: unknown,
  keys = false,
  secrets: ReadonlySet<string> = new Set(),
): string[] => {
  const names = new Set<string>();
  if (Object.keys(handed).length === 0) return [];
  const expand = handedValuesFor(secrets);
  const visit = (v: unknown, userKeys: boolean): void => {
    if (typeof v === "object" && v !== null) {
      for (const [k, field] of Object.entries(v)) {
        if (userKeys) visit(k, false);
        visit(field, userKeys || k === "json_schema" || k === "structured_output");
      }
    } else if (typeof v === "string" || typeof v === "number") {
      for (const name of handedIn(handed, String(v), expand)) names.add(name);
    }
  };
  visit(value, keys);
  return [...names].sort();
};

export const checkPublication = (value: unknown, keys = false): void => {
  const active = scope.getStore();
  if (active === undefined) return;
  const names = contentNames(active.handed, value, keys, active.secrets);
  if (names.length > 0)
    throw new Refusal(
      "unsupported",
      `Publication would include a handed value (${names.join(", ")}).`,
      {
        details: { reason: "env_in_arguments", names },
        next_action: "Pass the value only in the handed environment.",
      },
    );
};

export type RecordFormat = "record" | "result" | "event";

export const storedJson = (
  path: string,
  value: unknown,
  format: RecordFormat = "record",
): string => {
  checkPublication(path);
  if (format === "record" || value === null || typeof value !== "object") checkPublication(value);
  else {
    // These two codecs own their top-level tags. A field named "status" in user data is
    // still inspected, including inside a structured result.
    for (const [key, item] of Object.entries(value)) {
      if (key !== "kind" && key !== "status") checkPublication(item, key === "structured_output");
    }
  }
  return `${JSON.stringify(value, null, format === "event" ? undefined : 2)}\n`;
};

/** Plain-text state participates in the same publication check as JSON drafts and identifiers. */
export const writeText = async (path: string, text: string): Promise<void> => {
  checkPublication([path, text]);
  await writeFile(path, text);
};

// A child's output, already masked, is kept only through these: the same check as every other
// stored string, so a masker that let a value through stops the write instead of keeping it.
export const appendText = async (path: string, text: string): Promise<void> => {
  checkPublication([path, text]);
  await appendFile(path, text);
};

export const appendTextSync = (path: string, text: string): void => {
  checkPublication([path, text]);
  appendFileSync(path, text);
};

// A display marker is never an identity, even when a replacement runner has no old values.
export const unsafeSession = (
  ref: SessionRef,
  handed = scope.getStore()?.handed ?? {},
  secrets = scope.getStore()?.secrets ?? new Set<string>(),
): readonly string[] | undefined => {
  const names = contentNames(handed, ref, false, secrets);
  if (names.length > 0) return names;
  return ref.id.includes(HIDDEN) || ref.file?.includes(HIDDEN)
    ? Object.keys(handed).sort()
    : undefined;
};

export const checkSession = (ref: SessionRef): void => {
  const names = unsafeSession(ref);
  if (names !== undefined)
    throw new Refusal("unsupported", "A protected session identity cannot be stored or used.", {
      details: { reason: "env_in_session", names },
    });
};
