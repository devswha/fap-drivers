import { expect, test } from "bun:test";
import { check, render } from "../coverage/acp.ts";
import { extract } from "../coverage/acp-extract.ts";
import type { Verdict } from "../coverage/acp-verdicts.ts";

test("the committed table is the strict one: no stable row is planned, every proof is exported", () => {
  expect(check(false, true)).toMatch(/^ACP coverage: stable 198 rows, .* planned 0, blank 0$/);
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
  const decision = "host src/wire/acp/recover.ts" as Verdict;
  expect(() => render([row], new Map([[row.id, decision]]), new Map([[row.id, ["A04"]]]))).toThrow(
    "Invalid verdict for v1:agent:session/load",
  );
});

test("a new stable row or a nonexistent target fails with the row id", () => {
  const row = { id: "v1:agent:session/cancel", version: "v1", stable: true };
  expect(() => render([row], new Map(), new Map())).toThrow(`Missing verdict: ${row.id}`);
  for (const decision of [
    "call missing_op",
    "planned A9",
    "event missing_kind",
  ] satisfies Verdict[]) {
    expect(() =>
      render([row], new Map([[row.id, decision]]), new Map([[row.id, ["A13"]]])),
    ).toThrow(`Invalid verdict for ${row.id}`);
  }
});

const known = {
  capabilities: {
    v1: { agent: { loadSession: "resume" }, client: { "fs.readTextFile": "served" } },
    v2: { agent: {}, client: {} },
  },
  faces: new Set(["R01-CAPS"]),
  exported: new Set(["A02-DECLARED", "A03-GATED", "A04-SESSION", "A06-UPDATES", "R01-CAPS"]),
} as const;
const one = (
  id: string,
  stable: boolean,
  decision: Verdict,
  proof?: readonly string[],
  strict = false,
) =>
  render(
    [{ id, version: id.slice(0, 2), stable }],
    new Map([[id, decision]]),
    new Map(proof === undefined ? [] : [[id, proof]]),
    known,
    strict,
  );

test("a capability verdict holds only when the ACP wire maps that field to that name", () => {
  expect(one("v1:AgentCapabilities:loadSession", true, "capability resume", ["A03"])).toContain(
    "capability `resume`",
  );
  expect(one("v1:ClientCapabilities:fs.readTextFile", true, "capability served", ["A02"])).toMatch(
    /capability 1, face 0/,
  );
  for (const [id, decision] of [
    ["v1:AgentCapabilities:loadSession", "capability sessions"],
    ["v1:AgentCapabilities:auth", "capability account"],
    ["v2:AgentCapabilities:loadSession", "capability resume"],
    ["v1:agent:session/load", "capability resume"],
  ] as const) {
    expect(() => one(id, true, decision, ["A03"])).toThrow(`Invalid verdict for ${id}`);
  }
});

test("a face verdict holds only for a clause the round-trip kit exports", () => {
  expect(one("v1:AgentCapabilities:_meta", true, "face R01", ["R01"])).toMatch(
    /stable 1 rows, call 0, event 0, host 0, capability 0, face 1, planned 0, blank 0/,
  );
  for (const clause of ["R02", "R0", "R"])
    expect(() => one("v1:AgentCapabilities:_meta", true, `face ${clause}`, [clause])).toThrow(
      "Invalid verdict for v1:AgentCapabilities:_meta",
    );
  expect(() => one("v1:AgentCapabilities:_meta", true, "face R01", ["A03"])).toThrow(
    "Face clause not among the proofs of v1:AgentCapabilities:_meta: R01",
  );
});

test("a deferred slice is for unstable rows only, and such a row names no proof", () => {
  const id = "v1:agent:providers/set";
  expect(one(id, false, "planned U2")).toContain("planned `U2`");
  expect(() => one(id, true, "planned U2")).toThrow(`Invalid verdict for ${id}`);
  expect(() => one(id, false, "planned U6")).toThrow(`Invalid verdict for ${id}`);
  expect(() => one(id, false, "planned U2", ["A11"])).toThrow(`Deferred row names a proof: ${id}`);
});

test("every other row names known clauses as its proof", () => {
  const id = "v1:agent:session/load";
  expect(one(id, true, "planned A3", ["A04", "R06"])).toContain("| A04, R06 |");
  expect(() => one(id, true, "planned A3")).toThrow(`Missing proof: ${id}`);
  expect(() => one(id, true, "planned A3", [])).toThrow(`Missing proof: ${id}`);
  expect(() => one(id, true, "planned A3", ["A20"])).toThrow(`Unknown clause for ${id}: A20`);
  expect(() => one(id, true, "planned A3", ["A04", "A04"])).toThrow(
    `Repeated clause for ${id}: A04`,
  );
  expect(() => render([], new Map(), new Map([[id, ["A04"]]]), known)).toThrow(
    `Stale proof: ${id}`,
  );
});

test("an event verdict names a kind of the entity vocabulary, never the wrapper", () => {
  const id = "v1:SessionUpdate:plan";
  expect(one(id, true, "event plan", ["A06"])).toContain("event `plan`");
  expect(() => one(id, true, "event vocabulary", ["A06"])).toThrow(`Invalid verdict for ${id}`);
});

test("strict: no stable row is planned, though an unstable one may be", () => {
  const id = "v1:agent:session/load";
  expect(one(id, true, "planned A3", ["A04"])).toContain("planned 1");
  expect(() => one(id, true, "planned A3", ["A04"], true)).toThrow(`Planned stable row: ${id}`);
  expect(one("v1:agent:providers/set", false, "planned U2", undefined, true)).toContain(
    "planned 0",
  );
});

test("strict: every clause a stable row names is one a kit exports", () => {
  const id = "v1:SessionUpdate:plan";
  expect(one(id, true, "event plan", ["A06"], true)).toContain("event 1");
  expect(() => one(id, true, "event plan", ["A06", "R02"], true)).toThrow(
    `Unexported clause for ${id}: R02`,
  );
  expect(one(id, true, "event plan", ["A06", "R02"])).toContain("| A06, R02 |");
});

// A capability row's read clause (A03 for the agent's fields, A02 for the client's) shows only that
// the field was read; the row is done when a clause exercises what the field gates.
test("strict: a stable capability row names a clause that uses the field, besides its read", () => {
  const agent = "v1:AgentCapabilities:loadSession";
  const client = "v1:ClientCapabilities:fs.readTextFile";
  expect(one(agent, true, "capability resume", ["A03"])).toContain("capability 1");
  expect(() => one(agent, true, "capability resume", ["A03"], true)).toThrow(
    `Capability row proved by its read alone: ${agent}`,
  );
  expect(one(agent, true, "capability resume", ["A03", "A04"], true)).toContain("capability 1");
  expect(() => one(client, true, "capability served", ["A02"], true)).toThrow(
    `Capability row proved by its read alone: ${client}`,
  );
  // The using clause must be one a kit exports: A08 is not exported here.
  expect(() => one(client, true, "capability served", ["A02", "A08"], true)).toThrow(
    `Unexported clause for ${client}: A08`,
  );
  expect(one(client, true, "capability served", ["A02", "A06"], true)).toContain("capability 1");
});

test("a host row names a file of the generic wire, src/wire/acp/, that answers the method", () => {
  expect(one("v1:agent:session/load", true, "host src/wire/acp/session.ts", ["A04"])).toContain(
    "host 1",
  );
  const id = "v1:client:session/request_permission";
  expect(() => one(id, true, "host src/driver-kit/acp-frames.ts", ["A07"])).toThrow(
    `Invalid verdict for ${id}`,
  );
});
