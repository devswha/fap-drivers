import { expect, test } from "bun:test";
import { join } from "node:path";
import { listenRpc } from "./support/hc-rpc.ts";
import { makeRig } from "./support/rig.ts";

for (const state of ["working", "error", "done"]) {
  test(`terminal hello checks ${state} after the startup wait`, async () => {
    const rig = makeRig();
    const socket = join(rig.base, "startup.sock");
    let labels: unknown;
    const calls: string[] = [];
    try {
      const server = await listenRpc(socket, (method, params) => {
        calls.push(method);
        switch (method) {
          case "terminal.run":
            labels = params["labels"];
            return { address: "t1", state: "live" };
          case "terminal.get":
            return { address: "t1", labels, state: "live", status: { state } };
          case "terminal.wait":
            return { ended: state !== "working", status: state };
          default:
            throw new Error(method);
        }
      });
      try {
        const bridge = join(import.meta.dir, "../src/bridges/hc-terminal.ts");
        const child = Bun.spawn([process.execPath, bridge, "--", "agent"], {
          env: { HOME: rig.base, PATH: rig.base, HC_SOCKET: socket, FAP_THREAD: "startup" },
          stdin: new Blob(['{"type":"hello","id":"h"}\n']),
          stdout: "pipe",
          stderr: "pipe",
          timeout: 10000,
        });
        const [code, out, err] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(calls).toContain("terminal.wait");
        expect(calls.at(-1)).toBe("terminal.get");
        if (state === "done") {
          expect(code).toBe(0);
          expect(JSON.parse(out)).toEqual({ type: "ready", id: "h" });
        } else {
          expect(out).toBe("");
          expect(code).toBe(1);
          expect(err).toContain(`is ${state}`);
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      rig.dispose();
    }
  }, 15000);
}
