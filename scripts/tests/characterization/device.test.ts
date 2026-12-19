import { test } from "bun:test";
import { ok, quietAll } from "../support/client.ts";
import { CHOOSING, makeReach } from "../support/reach.ts";
import { makeRig } from "../support/rig.ts";
import { compare } from "./baseline.ts";

// The receipt of a send to a thread on another machine: its key set is the golden, the same on
// the per-call route and on the pipe route, where a path the device names arrives as remote_*.

for (const route of ["exec", "pipe"] as const) {
  test(`device receipt keys, ${route} route`, async () => {
    const rig = makeRig();
    const reach = makeReach(rig, "ssh");
    const client = reach.client(route === "pipe" ? CHOOSING : {});
    try {
      const made = ok(
        await client.device("far-box").thread_create({ harness: "echo", name: "sample" }),
      );
      const thread = `far-box/${made.thread.thread}`;

      const receipt = ok(await client.thread_send({ thread, message: "hello" }));

      await compare("device", "receipt keys", Object.keys(receipt).sort());
    } finally {
      await client.close();
      await quietAll(reach.there);
      rig.dispose();
    }
  });
}
