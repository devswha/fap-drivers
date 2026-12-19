import { isRecord } from "../disk/files.ts";

// Checks a JSON value against a JSON Schema (draft 2020-12 assertions; annotations such as
// `format`, `title` and `description` assert nothing). Local `$ref`s (`#`, `#/$defs/...`,
// `#/definitions/...`) are followed; a ref this module cannot resolve fails the check rather
// than passing a value nobody checked. Answers the first mismatch, or undefined when the value
// satisfies the schema.

export type Mismatch = { readonly path: string; readonly problem: string };

type Schema = Readonly<Record<string, unknown>>;
type Check = (value: unknown, schema: Schema, path: string) => Mismatch | undefined;

const typeOf = (value: unknown): string => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
};

const isType = (value: unknown, type: unknown): boolean => {
  const actual = typeOf(value);
  return actual === type || (type === "number" && actual === "integer");
};

const equal = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, at) => equal(item, b[at]));
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => equal(a[key], b[key]));
  }
  return a === b;
};

const at = (path: string, key: string | number): string =>
  typeof key === "number"
    ? `${path}[${key}]`
    : /^[A-Za-z_$][\w$]*$/.test(key)
      ? `${path}.${key}`
      : `${path}[${JSON.stringify(key)}]`;

const num = (schema: Schema, key: string): number | undefined =>
  typeof schema[key] === "number" ? schema[key] : undefined;

const generic: Check = (value, schema, path) => {
  const type = schema["type"];
  const types = Array.isArray(type) ? type : type === undefined ? [] : [type];
  if (types.length > 0 && !types.some((one) => isType(value, one)))
    return { path, problem: `expected ${types.join(" or ")}, got ${typeOf(value)}` };
  if (Array.isArray(schema["enum"]) && !schema["enum"].some((one) => equal(one, value)))
    return { path, problem: `expected one of ${JSON.stringify(schema["enum"])}` };
  if (Object.hasOwn(schema, "const") && !equal(schema["const"], value))
    return { path, problem: `expected ${JSON.stringify(schema["const"])}` };
  return undefined;
};

const numeric: Check = (value, schema, path) => {
  if (typeof value !== "number") return undefined;
  const bounds: readonly [string, (bound: number) => boolean, string][] = [
    ["minimum", (bound) => value >= bound, ">="],
    ["maximum", (bound) => value <= bound, "<="],
    ["exclusiveMinimum", (bound) => value > bound, ">"],
    ["exclusiveMaximum", (bound) => value < bound, "<"],
    ["multipleOf", (bound) => Number.isInteger(value / bound), "a multiple of"],
  ];
  for (const [key, holds, word] of bounds) {
    const bound = num(schema, key);
    if (bound !== undefined && !holds(bound)) return { path, problem: `expected ${word} ${bound}` };
  }
  return undefined;
};

const textual: Check = (value, schema, path) => {
  if (typeof value !== "string") return undefined;
  const length = Array.from(value).length;
  const min = num(schema, "minLength");
  const max = num(schema, "maxLength");
  if (min !== undefined && length < min)
    return { path, problem: `expected at least ${min} characters` };
  if (max !== undefined && length > max)
    return { path, problem: `expected at most ${max} characters` };
  const pattern = schema["pattern"];
  if (typeof pattern === "string" && !new RegExp(pattern, "u").test(value))
    return { path, problem: `expected to match ${pattern}` };
  return undefined;
};

const sized = (count: number, schema: Schema, path: string, noun: string): Mismatch | undefined => {
  const min = num(schema, `min${noun}`);
  const max = num(schema, `max${noun}`);
  if (min !== undefined && count < min)
    return { path, problem: `expected at least ${min} ${noun.toLowerCase()}` };
  if (max !== undefined && count > max)
    return { path, problem: `expected at most ${max} ${noun.toLowerCase()}` };
  return undefined;
};

const makeChecker = (root: Schema) => {
  const resolve = (ref: string): unknown => {
    if (!ref.startsWith("#")) return undefined;
    let node: unknown = root;
    for (const part of ref
      .slice(1)
      .split("/")
      .filter((piece) => piece !== "")) {
      const key = decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~");
      node = isRecord(node) ? node[key] : undefined;
    }
    return node;
  };

  const sub = (value: unknown, schema: unknown, path: string): Mismatch | undefined => {
    if (schema === true || schema === undefined) return undefined;
    if (schema === false) return { path, problem: "no value is allowed here" };
    return isRecord(schema) ? check(value, schema, path) : undefined;
  };

  const array: Check = (value, schema, path) => {
    if (!Array.isArray(value)) return undefined;
    const prefix = Array.isArray(schema["prefixItems"]) ? schema["prefixItems"] : [];
    for (const [index, item] of value.entries()) {
      const found = sub(
        item,
        index < prefix.length ? prefix[index] : schema["items"],
        at(path, index),
      );
      if (found !== undefined) return found;
    }
    if (
      schema["uniqueItems"] === true &&
      value.some((item, i) => value.findIndex((other) => equal(other, item)) !== i)
    )
      return { path, problem: "expected unique items" };
    return sized(value.length, schema, path, "Items");
  };

  const object: Check = (value, schema, path) => {
    if (!isRecord(value)) return undefined;
    const properties = isRecord(schema["properties"]) ? schema["properties"] : {};
    const required = Array.isArray(schema["required"]) ? schema["required"] : [];
    const missing = required.find(
      (name) => typeof name === "string" && !Object.hasOwn(value, name),
    );
    if (typeof missing === "string")
      return { path, problem: `missing required property ${JSON.stringify(missing)}` };
    for (const [key, item] of Object.entries(value)) {
      const declared = Object.hasOwn(properties, key);
      const found = sub(
        item,
        declared ? properties[key] : schema["additionalProperties"],
        at(path, key),
      );
      if (found !== undefined)
        return declared || schema["additionalProperties"] !== false
          ? found
          : { path, problem: `unexpected property ${JSON.stringify(key)}` };
    }
    return sized(Object.keys(value).length, schema, path, "Properties");
  };

  const composed: Check = (value, schema, path) => {
    const all = Array.isArray(schema["allOf"]) ? schema["allOf"] : [];
    for (const part of all) {
      const found = sub(value, part, path);
      if (found !== undefined) return found;
    }
    const any = schema["anyOf"];
    if (Array.isArray(any) && !any.some((part) => sub(value, part, path) === undefined))
      return { path, problem: "matches none of anyOf" };
    const one = schema["oneOf"];
    if (
      Array.isArray(one) &&
      one.filter((part) => sub(value, part, path) === undefined).length !== 1
    )
      return { path, problem: "expected to match exactly one of oneOf" };
    if (Object.hasOwn(schema, "not") && sub(value, schema["not"], path) === undefined)
      return { path, problem: "matches the schema under not" };
    return undefined;
  };

  const check = (value: unknown, schema: Schema, path: string): Mismatch | undefined => {
    const ref = schema["$ref"];
    if (typeof ref === "string") {
      const target = resolve(ref);
      if (target === undefined) return { path, problem: `cannot resolve $ref ${ref}` };
      const found = sub(value, target, path);
      if (found !== undefined) return found;
    }
    for (const step of [generic, numeric, textual, array, object, composed]) {
      const found = step(value, schema, path);
      if (found !== undefined) return found;
    }
    return undefined;
  };

  return (value: unknown): Mismatch | undefined => sub(value, root, "$");
};

/** The first place `value` breaks `schema`, or undefined when it satisfies it. */
export const schemaMismatch = (value: unknown, schema: unknown): Mismatch | undefined =>
  typeof schema === "boolean"
    ? schema
      ? undefined
      : { path: "$", problem: "no value is allowed here" }
    : makeChecker(isRecord(schema) ? schema : {})(value);
