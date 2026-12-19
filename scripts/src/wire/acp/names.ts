import { isRecord, type Json } from "../../core/disk/files.ts";
import v1 from "../../../vendor/acp/v1/schema.unstable.json" with { type: "json" };
import v2 from "../../../vendor/acp/v2/schema.unstable.json" with { type: "json" };

// ACP writes camelCase field names and FAP snake_case. Only the names the pinned schema defines are
// renamed, each to its snake form and back: a key of the agent's own (a snake_case extra inside a
// known variant, a vendor field) passes unchanged both ways, so a value read in and written out is
// the value the agent sent. Inside a value that is the agent's own and passed on unread (`_meta`, a
// tool's raw input and output, a schema) nothing is renamed, and a content block of a type the
// schema does not define is kept whole, as a send keeps it (core/content/content.ts). The one key that
// cannot come back as written is an agent's own key spelled as the snake form of a schema name.

const OPAQUE = new Set(["_meta", "rawInput", "rawOutput", "raw_input", "raw_output", "schema"]);

const snakeOf = (key: string): string =>
  key.replace(/[A-Z]/g, (upper) => `_${upper.toLowerCase()}`);

const definitions = (schema: unknown): Json => {
  const defs = isRecord(schema) ? schema["$defs"] : undefined;
  return isRecord(defs) ? defs : {};
};

// Every property name a schema node or any node nested in it declares.
const namesIn = (node: unknown, into: Set<string>): Set<string> => {
  if (Array.isArray(node)) for (const each of node) namesIn(each, into);
  if (!isRecord(node)) return into;
  const properties = node["properties"];
  if (isRecord(properties)) for (const name of Object.keys(properties)) into.add(name);
  for (const value of Object.values(node)) namesIn(value, into);
  return into;
};

const SCHEMAS: readonly unknown[] = [v1, v2];
const NAMES = namesIn(
  SCHEMAS.map((schema) => Object.values(definitions(schema))),
  new Set(),
);
const TO_SNAKE = new Map(
  [...NAMES].filter((name) => snakeOf(name) !== name).map((name) => [name, snakeOf(name)]),
);
const TO_CAMEL = new Map([...TO_SNAKE].map(([camel, snake]) => [snake, camel]));

// The content block types the schema defines; a block of any other type is the agent's own.
const blockTypes = (schema: unknown): Set<string> => {
  const types = new Set<string>();
  const union = definitions(schema)["ContentBlock"];
  const listed = isRecord(union) ? (union["oneOf"] ?? union["anyOf"]) : undefined;
  const branches = Array.isArray(listed) ? listed : [];
  for (const branch of branches) {
    const properties = isRecord(branch) ? branch["properties"] : undefined;
    const type = isRecord(properties) ? properties["type"] : undefined;
    if (isRecord(type) && typeof type["const"] === "string") types.add(type["const"]);
  }
  return types;
};
const BLOCK_TYPES = new Set(SCHEMAS.flatMap((schema) => [...blockTypes(schema)]));

// Whether a schema node (through its refs and unions) only ever holds a fixed string: a const, an
// enum, or a union of those.
const isFixedString = (node: unknown, defs: Json, seen: Set<string>): boolean => {
  if (!isRecord(node)) return false;
  const ref = node["$ref"];
  if (typeof ref === "string") {
    const name = ref.slice(ref.lastIndexOf("/") + 1);
    if (seen.has(name)) return false;
    return isFixedString(defs[name], defs, new Set([...seen, name]));
  }
  if (typeof node["const"] === "string") return true;
  if (Array.isArray(node["enum"])) return node["enum"].every((each) => typeof each === "string");
  for (const key of ["oneOf", "anyOf", "allOf"] as const) {
    const branches = node[key];
    if (Array.isArray(branches) && branches.length > 0)
      return branches.every((branch) => isFixedString(branch, defs, seen));
  }
  return false;
};

// Every property name that, somewhere in a pinned schema, holds a fixed string (a type, a kind, a
// status, a mode): the values a reader dispatches on.
const fixedIn = (schema: unknown): Set<string> => {
  const defs = definitions(schema);
  const found = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) for (const each of node) visit(each);
    if (!isRecord(node)) return;
    const properties = node["properties"];
    if (isRecord(properties))
      for (const [name, property] of Object.entries(properties))
        if (isFixedString(property, defs, new Set())) found.add(name);
    for (const value of Object.values(node)) visit(value);
  };
  visit(Object.values(defs));
  return found;
};

// Whether a schema node places no constraint on what it holds: no type, no ref, no union, no enum.
// Such a value is the agent's own data (a tool's raw input or output, `_meta`), never a field of
// the protocol that anything decides by.
// An object that declares no properties and allows any (as `_meta` is) is open too.
const isOpen = (node: unknown): boolean => {
  if (!isRecord(node)) return false;
  const constrained = ["$ref", "oneOf", "anyOf", "allOf", "enum", "const", "properties"].some(
    (key) => Object.hasOwn(node, key),
  );
  if (constrained) return false;
  const type = node["type"];
  if (type === undefined) return true;
  const types = Array.isArray(type) ? type : [type];
  return types.includes("object") && node["additionalProperties"] !== false;
};

// Each property name a schema declares, split by whether that declaration leaves its value open.
const declaredIn = (schema: unknown, open: Set<string>, closed: Set<string>): void => {
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) for (const each of node) visit(each);
    if (!isRecord(node)) return;
    const properties = node["properties"];
    if (isRecord(properties))
      for (const [name, property] of Object.entries(properties))
        (isOpen(property) ? open : closed).add(name);
    for (const value of Object.values(node)) visit(value);
  };
  visit(Object.values(definitions(schema)));
};

const OPEN_SEEN = new Set<string>();
const CLOSED_SEEN = new Set<string>();
for (const schema of SCHEMAS) declaredIn(schema, OPEN_SEEN, CLOSED_SEEN);

/**
 * The property names whose value every pinned v1 and v2 declaration leaves open: the agent's own
 * data. A name declared open in one place and constrained in another (`content`) is not one.
 */
export const OPEN_FIELDS: ReadonlySet<string> = new Set(
  [...OPEN_SEEN].filter((name) => !CLOSED_SEEN.has(name)),
);

/** The property names whose values are discriminators somewhere in v1 or v2. */
export const DISCRIMINATORS: ReadonlySet<string> = new Set(
  SCHEMAS.flatMap((schema) => [...fixedIn(schema)]),
);

const renamed =
  (names: ReadonlyMap<string, string>) =>
  (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(renamed(names));
    if (!isRecord(value)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [
        names.get(key) ?? key,
        OPAQUE.has(key) ? inner : renamed(names)(inner),
      ]),
    );
  };

/** An ACP value with FAP's snake_case names. */
export const toFap = renamed(TO_SNAKE);
/** A FAP value with ACP's camelCase names. */
export const toAcp = renamed(TO_CAMEL);

/** `toFap` of an object, as an object. */
export const fapObject = (value: Json): Json => {
  const converted = toFap(value);
  return isRecord(converted) ? converted : {};
};

const whole =
  (rename: (value: unknown) => unknown) =>
  (block: Json): Json => {
    if (typeof block["type"] !== "string" || !BLOCK_TYPES.has(block["type"])) return block;
    const converted = rename(block);
    return isRecord(converted) ? converted : block;
  };

/** Whether a pinned schema names this block type; a block of any other type is kept whole. */
export const isSchemaBlock = (type: string): boolean => BLOCK_TYPES.has(type);

/** A content block in FAP's names; one of a type the schema does not define is kept whole. */
export const blockToFap = whole(toFap);
/** A content block in ACP's names; one of a type the schema does not define is kept whole. */
export const blockToAcp = whole(toAcp);
