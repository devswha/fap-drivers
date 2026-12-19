import { MIN_HANDED } from "./redact.ts";
import { Refusal } from "../primitives/result.ts";
import { isMcpName } from "../primitives/host-names.ts";

// Secret values (connect({ secrets }) and MCP credentials) are masked whole and by each
// whitespace-separated part of at least MIN_HANDED characters. Refusal at admission shares that
// same floor so no shorter piece can be stored in the clear.

export { MCP_PREFIX } from "../primitives/host-names.ts";

const PART = /\S+/g;

// Authentication schemes a credential value may lead with (IANA HTTP Authentication Scheme
// Registry and common token prefixes), matched case-insensitively when a credential follows.
const SCHEMES = new Set([
  "basic",
  "bearer",
  "digest",
  "dpop",
  "hoba",
  "mutual",
  "negotiate",
  "ntlm",
  "privatetoken",
  "scram-sha-1",
  "scram-sha-256",
  "vapid",
  "aws4-hmac-sha256",
  "token",
  "bot",
  "apikey",
  "key",
]);

/** Whitespace-separated parts of `value` that meet the MIN_HANDED masking floor. */
export const secretPieces = (value: string): string[] =>
  [...value.matchAll(PART)].map((match) => match[0]).filter((part) => part.length >= MIN_HANDED);

/** Validates `value` as a maskable secret and returns its >= MIN_HANDED pieces. */
export const secretParts = (
  value: string,
  allowScheme: boolean,
): { readonly ok: true; readonly parts: readonly string[] } | { readonly ok: false } => {
  if (value === "") return { ok: true, parts: [] };
  const pieces = [...value.matchAll(PART)].map((match) => match[0]);
  const [first = "", ...rest] = pieces;
  const credentials =
    allowScheme && rest.length > 0 && SCHEMES.has(first.toLowerCase()) ? rest : pieces;
  if (value.length < MIN_HANDED || credentials.some((piece) => piece.length < MIN_HANDED)) {
    return { ok: false };
  }
  return { ok: true, parts: pieces.filter((part) => part.length >= MIN_HANDED) };
};

/** Values checked for masking and publication on a single handed entry. */
export const handedValuesFor =
  (secretNames?: ReadonlySet<string>) =>
  (name: string, value: string): readonly string[] =>
    isMcpName(name) || secretNames?.has(name) === true ? [value, ...secretPieces(value)] : [value];

/** All values to hide from outputs and logs: whole values plus secret pieces where marked. */
export const hiddenValues = (
  handed: Readonly<Record<string, string>>,
  secretNames?: ReadonlySet<string>,
): string[] => {
  const expand = handedValuesFor(secretNames);
  return [...new Set(Object.entries(handed).flatMap(([name, value]) => expand(name, value)))];
};

/** Wire payload handed over runner stdin / FIFO: JSON map alone unless secret names are marked. */
export const handedPayload = (
  handed: Readonly<Record<string, string>>,
  secretNames: ReadonlySet<string>,
): string =>
  secretNames.size === 0
    ? JSON.stringify(handed)
    : `${JSON.stringify(handed)}\n${JSON.stringify([...secretNames].sort())}`;

/** String-valued entries from a map, stored in a null-prototype object. */
export const onlyStrings = (
  map: Readonly<Record<string, unknown>> | undefined,
): Record<string, string> => {
  const out: Record<string, string> = Object.create(null);
  if (map === undefined) return out;
  for (const [key, value] of Object.entries(map)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
};

/** Sorted keys defined with non-undefined values in both maps. */
export const overlapKeys = (
  a: Readonly<Record<string, unknown>> | undefined,
  b: Readonly<Record<string, unknown>> | undefined,
): string[] =>
  a === undefined || b === undefined
    ? []
    : Object.keys(a)
        .filter((k) => a[k] !== undefined && Object.hasOwn(b, k) && b[k] !== undefined)
        .sort();

/** Rejects duplicate env/secrets keys and secret values whose pieces cannot be masked safely. */
export const refuseSecrets = (
  duplicates: readonly string[],
  secrets: Readonly<Record<string, string>>,
): void => {
  if (duplicates.length > 0) {
    throw new Refusal(
      "invalid_arguments",
      `connect({ env }) and connect({ secrets }) both set ${duplicates.join(", ")}.`,
      {
        next_action: "Pass each variable in either env or secrets, never both.",
        details: { reason: "env_secret_duplicate", names: [...duplicates] },
      },
    );
  }
  const short = Object.entries(secrets)
    .filter(([, value]) => value !== "" && !secretParts(value, true).ok)
    .map(([name]) => name)
    .sort();
  if (short.length === 0) return;
  throw new Refusal(
    "invalid_arguments",
    `connect({ secrets }) set ${short.join(", ")} to a value with a part shorter than ${MIN_HANDED} characters, which cannot be hidden on its own.`,
    {
      next_action: `Give secret values of at least ${MIN_HANDED} characters in every space-separated part (apart from a leading scheme like Bearer).`,
      details: { reason: "secret_too_short_to_mask", names: short },
    },
  );
};
