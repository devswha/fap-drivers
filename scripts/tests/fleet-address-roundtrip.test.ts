import { expect, test } from "bun:test";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { isRecord } from "../src/core/disk/files.ts";
import { ok, quiet, WAIT_MS } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";
import {
  delivered,
  DEVICE,
  FAKE,
  named,
  omoSdk,
  ON_DEVICE,
  RECORDED_ID,
} from "./support/omo-rig.ts";

// Machine 2 has its own empty state. It asks the coordinator over hc, and accepts
// only the node ID actually printed on stdout (no reconstruction from machine/thread).
const printedNode = async (env: Record<string, string>, name: string) => {
  const cli = join(import.meta.dir, "..", "cli.ts");
  const child = Bun.spawn([process.execPath, cli, "fleet", "--json"], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`fleet failed: ${err} ${out}`);
  const json: unknown = JSON.parse(out);
  if (!isRecord(json) || json["kind"] !== "ok" || !Array.isArray(json["nodes"]))
    throw new Error("missing fleet nodes");
  const rows = json["nodes"].filter(isRecord).filter((row) => row["name"] === name);
  expect(rows).toHaveLength(1);
  const id = rows[0]?.["id"];
  if (typeof id !== "string") throw new Error("fleet row has no id");
  return { id, node: rows[0] };
};
const roster = JSON.stringify({
  machines: [{ name: "coord[CLI]", host: "coordinator", state: "connected" }],
});
for (const harness of ["echo", "omo"])
  test(`machine 2 reuses fleet JSON ID for ${harness === "echo" ? "a coordinator thread" : "a coordinator-controlled third-device relay session"}`, async () => {
    const rig = makeRig();
    const reach = makeReach(rig, "hc");
    const PATH = reach.program("omo", `exec '${FAKE}' "$@"`);
    const common = {
      PATH,
      ...omoSdk(rig),
      FAP_DRIVERS_RELAY_POLL_MS: "0",
      FAKE_REMOTE_MACHINE: "coordinator",
      FAKE_HC_MACHINES: roster,
    };
    const client = reach.client({ ...common, FAP_DRIVERS_MACHINE: "reader" });
    const coord = reach.owner({ ...common, FAP_DRIVERS_MACHINE: "coordinator" });
    const name = `proof-${harness}`;
    let thread: string | undefined;
    try {
      const place = harness === "echo" ? coord : coord.device(DEVICE);
      const first = ok(await place.thread_create({ harness, name, prompt: "first" }));
      thread = first.thread.thread;
      await quiet(coord, thread);
      const { id, node } = await printedNode(
        { ...reach.env, ...common, FAP_DRIVERS_MACHINE: "reader" },
        name,
      );
      expect(id).toBe(`coordinator/${thread}`);
      expect(node).toMatchObject(
        harness === "omo"
          ? {
              controller: "coordinator",
              machine: DEVICE,
              transport: "relay",
              session_id: RECORDED_ID,
            }
          : { machine: "coordinator", transport: "local" },
      );
      expect(await client.thread_read({ thread: id })).toMatchObject({
        kind: "ok",
        thread: { thread, name, turns: 1 },
      });
      expect(await client.thread_send({ thread: id, message: "copied from fleet" })).toMatchObject({
        kind: "ok",
        thread,
        turn_id: "t0002",
      });
      const settled = ok(await coord.thread_read({ thread, wait_ms: WAIT_MS }));
      expect(settled.thread.turns).toBe(2);
      expect(settled.turn?.status).toBe("success");
      if (harness === "omo") {
        expect(named("create").map((args) => args["device"])).toEqual([DEVICE]);
        expect(named("send").map((args) => args["thread"])).toEqual([ON_DEVICE, ON_DEVICE]);
        // The ID at the upstream port is the opened session, not the controller's harness ID.
        // This bound fixture addresses only the one real session held by the stand-in driver.
        const reader = connect({
          home: rig.base,
          env: { ...reach.env, ...common, FAP_DRIVERS_MACHINE: "reader" },
          tools: {
            ...toolsWith([]),
            callById: async (args) => {
              if (args["device"] !== DEVICE || args["thread"] !== RECORDED_ID)
                return {
                  details: {
                    result: {
                      kind: "error",
                      error: { code: "not_found", message: "No matching upstream session" },
                    },
                  },
                };
              const argv =
                args["op"] === "thread_read"
                  ? ["thread", "read", ON_DEVICE, "--json"]
                  : ["remote", "send", ON_DEVICE, String(args["message"]), "--no-wait", "--json"];
              const child = Bun.spawn([FAKE, ...argv], {
                env: reach.env,
                stdout: "pipe",
                stderr: "pipe",
              });
              const [out, err, code] = await Promise.all([
                new Response(child.stdout).text(),
                new Response(child.stderr).text(),
                child.exited,
              ]);
              if (code !== 0) throw new Error(err);
              return { text: out };
            },
          },
        });
        const session = node?.["session_id"];
        if (typeof session !== "string") throw new Error("missing upstream session UUID");
        const upstream = `${DEVICE}/${session}`;
        const wrong = `${DEVICE}/${thread}`;
        expect((await reader.thread_read({ thread: wrong })).kind).toBe("error");
        expect((await reader.thread_send({ thread: wrong, message: "wrong uuid" })).kind).toBe(
          "error",
        );
        expect(await reader.thread_read({ thread: upstream })).toMatchObject({
          kind: "ok",
          address: upstream,
        });
        expect(
          await reader.thread_send({ thread: upstream, message: "upstream session only" }),
        ).toMatchObject({ kind: "ok", address: upstream });
        expect(named("send").map((args) => args["thread"])).toEqual([ON_DEVICE, ON_DEVICE]);
        expect(delivered("upstream session only")).toBe(1);
        expect(ok(await coord.thread_read({ thread })).thread.turns).toBe(2);
      }
    } finally {
      rig.release();
      if (thread) await quiet(coord, thread);
      rig.dispose();
    }
  }, 60000);

test("fleet prints the original tools receiver after its placement name moves to a different device", async () => {
  const rig = makeRig();
  const reach = makeReach(rig, "hc");
  const other = "00000000000040008000000000000003";
  const owner = Bun.randomUUIDv7();
  const placement = "worker";
  let messages = ["original"];
  try {
    const coord = connect({
      env: {
        ...reach.env,
        HOME: reach.far,
        FAP_DRIVERS_STATE: reach.there.settings.stateDir,
        FAP_DRIVERS_WORKSPACE: reach.far,
        FAP_DRIVERS_MACHINE: "coordinator",
      },
      home: reach.far,
      tools: {
        ...toolsWith([]),
        thread_create: async () => ({
          details: { result: { kind: "ok", thread: { thread: owner, device: DEVICE } } },
        }),
      },
    });
    ok(
      await coord
        .device(placement)
        .thread_create({ harness: "omo", name: "tools-proof", prompt: "original" }),
    );
    const devices = [
      { id: DEVICE, name: "renamed", online: true },
      { id: other, name: placement, online: true },
    ];
    const PATH = reach.program(
      "omo",
      `case "$1 $2" in 'remote devices') echo '${JSON.stringify(devices)}';; 'thread list') echo '${JSON.stringify({ kind: "ok", threads: [{ thread: owner, device: DEVICE, status: "idle" }] })}';; *) exit 2;; esac`,
    );
    const env = {
      ...reach.env,
      PATH,
      FAP_DRIVERS_MACHINE: "reader",
      FAKE_REMOTE_MACHINE: "coordinator",
      FAKE_HC_MACHINES: roster,
    };
    rig.set("FAKE_REMOTE_MACHINE", "coordinator");
    rig.set("FAKE_HC_MACHINES", roster);
    const bound: unknown[] = [];
    const reader = connect({
      env,
      home: rig.base,
      tools: {
        ...toolsWith([]),
        callById: async (args) => {
          bound.push([args["device"], args["thread"], args["op"]]);
          if (args["device"] !== DEVICE || args["thread"] !== owner)
            return {
              details: {
                result: { kind: "error", error: { code: "not_found", message: "No such owner" } },
              },
            };
          if (args["op"] === "thread_send") messages = [...messages, String(args["message"])];
          return {
            details: {
              result: {
                kind: "ok",
                device: DEVICE,
                thread: owner,
                items: messages.map((content) => ({ role: "user", content })),
                turn_id: "t0002",
                delivery: "started",
              },
            },
          };
        },
      },
    });
    const { id } = await printedNode(env, "tools-proof");
    const read = await reader.thread_read({ thread: id });
    const sent = await reader.thread_send({ thread: id, message: "copied from fleet" });
    expect(bound).toEqual([
      [DEVICE, owner, "thread_read"],
      [DEVICE, owner, "thread_send"],
    ]);
    expect(read).toMatchObject({ kind: "ok", address: id, items: [{ content: "original" }] });
    expect(sent).toMatchObject({ kind: "ok", address: id, turn_id: "t0002" });
    expect(messages).toEqual(["original", "copied from fleet"]);
  } finally {
    rig.dispose();
  }
});
