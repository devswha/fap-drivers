import { isRecord, type Json } from "../src/core/disk/files.ts";

export type Row = { id: string; version: string; stable: boolean };

function record(value: unknown, label: string): Json {
  if (!isRecord(value)) throw new Error(`Expected object: ${label}`);
  return value;
}

/** Extract a single profile. The caller merges stable and unstable profiles by id. */
export function extract(metaInput: unknown, schema: unknown, stable: boolean): Row[] {
  const meta = record(metaInput, "meta");
  const major = meta["version"];
  if (major !== 1 && major !== 2) throw new Error("Expected ACP version 1 or 2");
  const version = `v${major}`;
  const defs = record(record(schema, "schema")["$defs"], "$defs");
  const rows: Row[] = [];
  function add(group: string, name: unknown) {
    if (typeof name !== "string" || !name) throw new Error(`Missing ${group} name`);
    rows.push({ id: `${version}:${group}:${name}`, version, stable });
  }
  for (const group of ["agent", "client", "protocol", "proxy"]) {
    const methods = meta[`${group}Methods`];
    if (group === "proxy" && methods === undefined) continue;
    for (const name of Object.values(record(methods, group))) add(group, name);
  }
  for (const [group, key] of [
    ["SessionUpdate", "sessionUpdate"],
    ["ContentBlock", "type"],
  ] as const) {
    const def = record(defs[group], group);
    const union = def["oneOf"] ?? def["anyOf"];
    if (!Array.isArray(union) || !union.length) throw new Error(`Missing ${group} variants`);
    for (const item of union) {
      const member = record(item, group);
      const discriminator = record(record(member["properties"], group)[key], key);
      add(group, discriminator["const"] ?? (member["title"] === "other" ? "other" : undefined));
    }
  }
  function fields(group: string, node: Json, prefix: string) {
    const ref = node["$ref"];
    if (typeof ref === "string") {
      fields(group, record(defs[ref.replace(/^#\/\$defs\//, "")], ref), prefix);
    }
    for (const key of ["anyOf", "allOf", "oneOf"]) {
      const branches = node[key];
      if (Array.isArray(branches)) {
        for (const branch of branches) fields(group, record(branch, key), prefix);
      }
    }
    for (const [name, field] of Object.entries(record(node["properties"] ?? {}, group))) {
      add(group, prefix + name);
      fields(group, record(field, name), `${prefix}${name}.`);
    }
  }
  for (const group of ["ClientCapabilities", "AgentCapabilities"]) {
    fields(group, record(defs[group], group), "");
  }
  return rows;
}
