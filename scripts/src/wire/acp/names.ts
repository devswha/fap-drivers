import { isRecord, type Json } from "../../core/files.ts";
import v1 from "../../../vendor/acp/v1/schema.unstable.json" with { type: "json" };
import v2 from "../../../vendor/acp/v2/schema.unstable.json" with { type: "json" };

// ACP writes camelCase field names and FAP snake_case. Only the names the pinned schema defines are
// renamed, each to its snake form and back: a key of the agent's own (a snake_case extra inside a
// known variant, a vendor field) passes unchanged both ways, so a value read in and written out is
// the value the agent sent. Inside a value that is the agent's own and passed on unread (`_meta`, a
// tool's raw input and output, a schema) nothing is renamed, and a content block of a type the
// schema does not define is kept whole, as a send keeps it (core/content.ts). The one key that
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
