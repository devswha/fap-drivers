#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord, type Json } from "../../src/core/disk/files.ts";
import type { Transcript } from "../../src/conformance/roundtrip-transcript.ts";
import { definitions, instanceOf, loadSchema, variants } from "../../src/conformance/acp-schema.ts";

// The synthetic round-trip transcript of each ACP version, built from its pinned schema: one update of every
// `session/update` variant, one block of every content type, and both sides' capability objects,
// each with a `_meta` at every level. Bytes a block carries are valid base64, as a send requires.
// `bun tests/support/acp-transcript.ts` writes them to the fixtures the round-trip test reads.

const VERSIONS = ["v1", "v2"] as const;
type Version = (typeof VERSIONS)[number];

export const transcriptFile = (version: Version): string =>
  join(import.meta.dir, "..", "fixtures", "roundtrip", `acp-${version}.json`);

const BYTES = "AAAA";

const withBytes = (block: Json): Json => {
  if (typeof block["data"] === "string") return { ...block, data: BYTES };
  const resource = block["resource"];
  if (isRecord(resource) && typeof resource["blob"] === "string")
    return { ...block, resource: { ...resource, blob: BYTES } };
  return block;
};

const each = (defs: Json, union: string, tag: string): Json[] =>
  [...variants(defs, union, tag)].map(([name, schema]) => {
    const made = instanceOf(defs, schema, name);
    if (!isRecord(made)) throw new Error(`no instance of ${union} ${name}`);
    return made;
  });

const object = (defs: Json, name: string): Json => {
  const made = instanceOf(defs, defs[name], name);
  if (!isRecord(made)) throw new Error(`no instance of ${name}`);
  return made;
};

// Shapes outside the pinned schema that real agents send: a key of the agent's own, in snake_case,
// inside a known variant must reach the client as the agent wrote it.
const EXTRAS: readonly Json[] = [
  {
    sessionUpdate: "tool_call",
    toolCallId: "extra-1",
    title: "vendor keys",
    vendor_field: { inner_key: 1, innerCamel: 2 },
  },
  // Statuses the schema leaves open: a bare one ACP may define later, and an agent's own (`_`).
  { sessionUpdate: "tool_call_update", toolCallId: "extra-1", status: "queued" },
  { sessionUpdate: "tool_call_update", toolCallId: "extra-1", status: "_queued" },
  // A variant no schema defines, which must reach the client whole.
  { sessionUpdate: "_vendor_progress", percent: 40, detail_text: { innerKey: "x" } },
];

export const buildTranscript = async (version: Version): Promise<Transcript> => {
  const defs = definitions(await loadSchema(`schema/${version}/schema.unstable.json`));
  return {
    version,
    agent_capabilities: object(defs, "AgentCapabilities"),
    client_capabilities: object(defs, "ClientCapabilities"),
    updates: [...each(defs, "SessionUpdate", "sessionUpdate"), ...EXTRAS],
    prompt: [
      ...each(defs, "ContentBlock", "type").map(withBytes),
      // v2 carries a block of a type no schema defines (its `other` branch), kept whole.
      ...(version === "v2"
        ? [{ type: "_vendor_card", cardId: "c-1", card_body: { innerKey: 1 } }]
        : []),
    ],
  };
};

if (import.meta.main)
  for (const version of VERSIONS)
    writeFileSync(
      transcriptFile(version),
      `${JSON.stringify(await buildTranscript(version), null, 2)}\n`,
    );
