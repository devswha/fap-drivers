import { expect, test } from "bun:test";
import { isRecord } from "../src/core/disk/files.ts";
import { definitions, instanceOf, loadSchema, variants } from "../src/conformance/acp-schema.ts";
import { blockToAcp, blockToFap, isSchemaBlock, toAcp, toFap } from "../src/wire/acp/names.ts";
import { CONTENT_BASELINE, isExtension } from "../src/driver-kit/capabilities.ts";
import { CARRIED } from "../src/driver-kit/acp.ts";

// Only the names the pinned schema defines are renamed, so a value read in and written out again
// is the value the agent sent, whatever keys of its own it carries.

for (const version of ["v1", "v2"] as const)
  test(`every definition of the pinned ${version} schema survives toFap then toAcp unchanged`, async () => {
    const defs = definitions(await loadSchema(`schema/${version}/schema.unstable.json`));
    for (const [name, schema] of Object.entries(defs)) {
      const value = instanceOf(defs, schema, name);
      expect([name, toAcp(toFap(value))]).toEqual([name, value]);
    }
  });

test("a name only v2 defines is renamed, and v2's skill block is a block of the schema", () => {
  expect(toFap({ replayFrom: { type: "start" }, idempotencyKey: "k" })).toEqual({
    replay_from: { type: "start" },
    idempotency_key: "k",
  });
  const skill = { type: "skill", skillId: "s" };
  expect(blockToAcp(blockToFap(skill))).toEqual(skill);
  expect(blockToFap(skill)).not.toBe(skill);
});

test("a key of the agent's own passes unchanged both ways, a schema name is renamed", () => {
  const sent = { toolCallId: "c", vendor_field: { inner_key: 1, innerCamel: 2 } };
  const read = toFap(sent);
  expect(read).toEqual({ tool_call_id: "c", vendor_field: { inner_key: 1, innerCamel: 2 } });
  expect(toAcp(read)).toEqual(sent);
});

test("a block of a type the schema does not define is kept whole both ways", () => {
  const own = { type: "_vendor_block", someKey: 1, other_key: { mimeType: "x" } };
  expect(blockToFap(own)).toBe(own);
  expect(blockToAcp(own)).toBe(own);
  const image = { type: "image", data: "AA==", mimeType: "image/png" };
  const read = blockToFap(image);
  expect(isRecord(read) ? read["mime_type"] : undefined).toBe("image/png");
  expect(blockToAcp(read)).toEqual(image);
});

// The send gate takes a block a surface lists, or an extension block (driver-kit/capabilities.ts); the
// wire keeps whole a block no pinned schema names. They are one rule only while every type a
// surface can list is a schema's and no schema's type is an extension: a test fails otherwise.
test("every block type a surface can take is renamed by the wire, and only extension blocks are kept whole", async () => {
  for (const version of ["v1", "v2"] as const)
    for (const type of [
      ...CONTENT_BASELINE,
      ...CARRIED[version].filter((each) => each !== "other"),
    ])
      expect([version, type, isSchemaBlock(type)]).toEqual([version, type, true]);
  for (const version of ["v1", "v2"] as const) {
    const defs = definitions(await loadSchema(`schema/${version}/schema.unstable.json`));
    for (const type of variants(defs, "ContentBlock", "type").keys())
      expect([version, type, isSchemaBlock(type), isExtension(type)]).toEqual([
        version,
        type,
        true,
        false,
      ]);
  }
  expect(isSchemaBlock("_vendor_card")).toBe(false);
});
