import { expect, test } from "bun:test";
import { check, render } from "../coverage/acp.ts";
import { extract } from "../coverage/acp-extract.ts";
import type { Verdict } from "../coverage/acp-verdicts.ts";

test("the offline ACP check matches the committed table", () => {
  expect(check()).toMatch(/^ACP coverage: stable \d+ rows, .*blank 0$/);
});

test("extract includes proxy methods, open union variants and referenced capability fields", () => {
  const member = { properties: { sessionUpdate: { const: "message" } } };
  const other = { title: "other", properties: { type: { type: "string" } } };
  const meta = {
    version: 2,
    agentMethods: {},
    clientMethods: {},
    protocolMethods: {},
    proxyMethods: { init: "proxy/initialize" },
  };
  const rows = extract(
    meta,
    {
      $defs: {
        SessionUpdate: { oneOf: [member] },
        ContentBlock: { anyOf: [other] },
        ClientCapabilities: {
          properties: { fs: { anyOf: [{ $ref: "#/$defs/Fs" }, { type: "null" }] } },
        },
        Fs: { properties: { read: { type: "boolean" } } },
        AgentCapabilities: { properties: {} },
      },
    },
    false,
  );
  expect(rows.map((row) => row.id)).toEqual([
    "v2:proxy:proxy/initialize",
    "v2:SessionUpdate:message",
    "v2:ContentBlock:other",
    "v2:ClientCapabilities:fs",
    "v2:ClientCapabilities:fs.read",
  ]);
  expect(rows.every((row) => !row.stable && row.version === "v2")).toBe(true);
});

test("a host verdict naming a file that lacks the method fails the check", () => {
  const row = { id: "v1:agent:session/load", version: "v1", stable: true };
  const decision = "host src/drivers/agy-acp.ts" as Verdict;
  expect(() => render([row], new Map([[row.id, decision]]))).toThrow(
    "Invalid verdict for v1:agent:session/load",
  );
});

test("a new stable row or a nonexistent target fails with the row id", () => {
  const row = { id: "v1:agent:session/cancel", version: "v1", stable: true };
  expect(() => render([row], new Map())).toThrow(`Missing verdict: ${row.id}`);
  for (const decision of [
    "call missing_op",
    "planned A9",
    "event missing_kind",
  ] satisfies Verdict[]) {
    expect(() => render([row], new Map([[row.id, decision]]))).toThrow(
      `Invalid verdict for ${row.id}`,
    );
  }
});
