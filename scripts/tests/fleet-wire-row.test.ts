import { expect, test } from "bun:test";
import { decodeLocal } from "../src/device/fleet-decode.ts";

test("a device row keeps its fleet fields and loses anything else it carries", () => {
  const turn = { turn_id: "t0001", status: "success", started_at: "2026-11-24T00:00:00.000Z" };
  const origin = {
    by: { kind: "process", id: "process:1@far-box", machine: "far-box", secret: "x" },
    root: "far-box/a",
    ancestors: [],
    truncated: false,
    via: "local",
    recorded_at: "2026-11-24T00:00:00.000Z",
  };
  const row = {
    id: "far-box/a",
    machine: "far-box",
    thread: "a",
    name: "a",
    harness: "echo",
    model: "m1",
    cwd: "/w",
    workspace: "/w",
    status: "idle",
    freshness: "live",
    created_at: "2026-11-24T00:00:00.000Z",
    age_s: 5,
    updated_at: "2026-11-24T00:00:00.000Z",
    turns: 1,
    queued: 0,
    cost_usd: 0.1,
    tokens: 10,
    origin,
    root: "far-box/a",
    children: [],
    transport: "local",
    response: "LEAKED-RESPONSE",
    unknown_key: "LEAKED-UNKNOWN",
    last: { ...turn, response: "LEAKED-TURN", items: ["LEAKED-ITEM"], transcript: "LEAKED-T" },
    runner: { live: true, pid: 7, command: "LEAKED-RUNNER" },
  };

  const decoded = decodeLocal("far-box", { machine: "far-box", as_of: "", nodes: [row] });

  expect(decoded.nodes).toHaveLength(1);
  expect(decoded.nodes[0]).toMatchObject({ id: "far-box/a", cost_usd: 0.1, last: turn });
  expect(decoded.nodes[0]?.runner).toEqual({ live: true, pid: 7 });
  expect(JSON.stringify(decoded)).not.toContain("LEAKED");
  expect(decoded.nodes[0]?.watched).toBeNull();

  const watched = decodeLocal("far-box", { nodes: [{ ...row, watched: 2 }] });
  expect(watched.nodes[0]?.watched).toBe(2);
});

const fleetRow = () => {
  const origin = {
    by: { kind: "process", id: "process:1@peer", machine: "peer" },
    root: "peer/a",
    ancestors: [],
    truncated: false,
    via: "local",
    recorded_at: "2026-11-24T00:00:00.000Z",
  };
  return {
    id: "peer/a",
    machine: "peer",
    thread: "a",
    name: "a",
    harness: "echo",
    workspace: "/w",
    created_at: "2026-11-24T00:00:00.000Z",
    status: "idle",
    freshness: "live",
    age_s: 1,
    model: null,
    cwd: null,
    turns: 0,
    queued: 0,
    cost_usd: 0,
    tokens: 0,
    origin,
    transport: "local",
  };
};

test("fleet decoding drops malformed rows and aliases without poisoning valid rows", () => {
  const valid = fleetRow();
  const { origin } = valid;
  const decoded = decodeLocal("peer", {
    nodes: [valid, { ...valid, id: 17 }, { ...valid, origin: { malformed: true } }, null],
    aliases: {
      good: { node: "peer/a", origin },
      bad: { node: 17, origin },
      broken: { node: "peer/b", origin: { malformed: true } },
    },
  });

  expect(decoded.nodes).toHaveLength(1);
  expect(decoded.nodes[0]?.id).toBe("peer/a");
  expect(decoded.error).toContain("3 rows from peer were not fleet rows");
  expect(Object.keys(decoded.aliases)).toEqual(["good"]);
});

test("a missing node list is a device refusal rather than an empty fleet", () => {
  expect(() => decodeLocal("peer", { aliases: {} })).toThrow("answered fleet_local with no rows");
});

test("invalid required fields drop only their row and preserve zero and unknown counts", () => {
  const first = fleetRow();
  const last = {
    ...first,
    id: "peer/b",
    turns: null,
    queued: null,
    cost_usd: null,
    tokens: null,
    updated_at: "2026-11-25T00:00:00.000Z",
  };
  for (const key of [
    "id",
    "machine",
    "thread",
    "name",
    "harness",
    "workspace",
    "created_at",
    "turns",
    "queued",
    "cost_usd",
    "tokens",
  ]) {
    const invalid = { ...first, [key]: false };
    const decoded = decodeLocal("peer", { nodes: [first, invalid, last] });
    expect(decoded.error, key).toBe("1 rows from peer were not fleet rows");
    expect(decoded.nodes, key).toHaveLength(2);
    expect(decoded.nodes[0]).toMatchObject({ ...first, updated_at: first.created_at });
    expect(decoded.nodes[1]).toMatchObject(last);
  }
});
