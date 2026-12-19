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
