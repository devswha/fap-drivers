import { expect, test } from "bun:test";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";
import { ok } from "./support/client.ts";
const A = "00000000000040008000000000000001",
  B = "00000000000040008000000000000002",
  U = "01a21400-0000-7000-8000-0000000000a1";
test("a local tools create prints a monitor that selects the creator from another home", async () => {
  const rig = makeRig();
  try {
    const reach = makeReach(rig, "hc");
    const roster = (self: string) =>
      reach.program(
        "omo",
        `echo '${JSON.stringify([A, B].map((id, i) => ({ id, name: i ? "reader" : "creator", online: true, self: id === self })))}'`,
      );
    const made = ok(
      await connect({
        home: rig.base,
        env: { ...reach.env, PATH: roster(A) },
        tools: {
          ...toolsWith([]),
          thread_create: async () => ({
            details: { result: { kind: "ok", thread: { thread: U, device: A } } },
          }),
        },
      }).thread_create({ harness: "omo", prompt: "ready" }),
    );
    if (!("monitor" in made)) throw new Error("missing tools monitor");
    const bound: unknown[] = [];
    const reader = connect({
      home: reach.far,
      state_dir: join(reach.far, "reader-state"),
      env: { ...reach.env, PATH: roster(B) },
      tools: {
        ...toolsWith([]),
        callById: async (args) => {
          bound.push([args["device"], args["thread"]]);
          return { details: { result: { kind: "ok", thread: U, items: [] } } };
        },
      },
    });
    const read = await reader.thread_read({ thread: made.monitor.target });
    expect(bound).toEqual([[A, U]]);
    expect(read).toMatchObject({ kind: "ok", address: `${A}/${U}` });
    expect(made.prompt?.monitor.target).toBe(`${A}/${U}`);
  } finally {
    rig.dispose();
  }
});
