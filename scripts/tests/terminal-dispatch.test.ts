import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { isRecord, type Json } from "../src/core/disk/files.ts";
import { listenRpc } from "./support/hc-rpc.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => rig.dispose());

for (const interactive of [false, true]) {
  for (const stage of ["read", "verify", "sent", "diagnostic"] as const) {
    if (stage === "diagnostic" && interactive) continue;
    test(`terminal abort at ${stage} honors the dispatch boundary (interactive=${interactive})`, async () => {
      const sock = join(rig.base, "abort.sock");
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let labels: unknown;
      let reads = 0;
      let checks = 0;
      const actions: string[] = [];
      const hold = async () => {
        reached.resolve();
        await release.promise;
      };
      const server = await listenRpc(sock, async (method, params) => {
        switch (method) {
          case "terminal.run":
            labels = params["labels"];
            return { address: "t1", state: "live" };
          case "terminal.get":
            if (stage === "diagnostic" && actions.length === 1 && reads >= 2) await hold();
            if (stage === "verify" && reads === 1 && ++checks === (interactive ? 2 : 1))
              await hold();
            return { address: "t1", labels, state: "live", status: { state: "idle" } };
          case "terminal.read":
            reads += 1;
            if (stage === "read" && reads === 1) await hold();
            return { text: "prompt>", complete: true };
          case "terminal.send":
            actions.push(String(params["text"]));
            if (stage === "sent" && actions.length === 1) await hold();
            if (stage === "diagnostic" && actions.length === 1)
              return { wait: { ended: true, status: "error" } };
            return { wait: { ended: true, status: "idle" } };
          case "terminal.interrupt":
            actions.push("interrupt");
            return { interrupted: true };
          default:
            return { ended: true, status: "idle" };
        }
      });
      const bridge = join(import.meta.dir, "../src/bridges/hc-terminal.ts");
      const child = Bun.spawn(
        [process.execPath, bridge, ...(interactive ? ["--interactive"] : []), "--", "agent"],
        {
          env: { HOME: rig.base, PATH: rig.base, HC_SOCKET: sock, FAP_THREAD: "demo" },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          timeout: 10000,
        },
      );
      const write = async (frame: Json) => {
        await child.stdin.write(JSON.stringify(frame) + "\n");
        await child.stdin.flush();
      };
      const endings: Json[] = [];
      let overlap: unknown;
      try {
        await write({ type: "hello", id: "h" });
        let buffer = "";
        const decoder = new TextDecoder();
        for await (const chunk of child.stdout) {
          buffer += decoder.decode(chunk, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const event: unknown = JSON.parse(line);
            if (!isRecord(event)) throw new Error("bad frame");
            if (event["type"] === "ready") {
              await write({ type: "prompt", id: "p1", message: "first" });
              await Promise.race([
                reached.promise,
                child.exited.then(() => {
                  throw new Error("bridge exited before barrier");
                }),
              ]);
              await write({ type: "prompt", id: "busy", message: "overlap" });
              await write({ type: "abort" });
              await write({ type: "abort" });
              // A steer ack proves the bridge read the abort before the RPC completes.
              await write({ type: "steer", id: "barrier" });
            }
            if (event["id"] === "busy") overlap = event["status"];
            if (event["id"] === "barrier") release.resolve();
            if (event["type"] === "turn_ended") {
              endings.push(event);
              if (endings.length === 1)
                await write({ type: "prompt", id: "p2", message: "second" });
              else await child.stdin.end();
            }
          }
        }
        expect(await child.exited).toBe(0);
        expect(overlap).toBe("rejected");
        const sent = stage === "sent" || stage === "diagnostic";
        const delivered = stage === "sent" ? ["first", "interrupt"] : ["first"];
        expect(actions).toEqual(sent ? [...delivered, "second"] : ["second"]);
        expect(endings.map((e) => [e["status"], e["undispatched"]])).toEqual([
          ["interrupted", sent ? undefined : true],
          ["success", undefined],
        ]);
      } finally {
        release.resolve();
        if (child.exitCode === null) child.kill();
        await child.exited;
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }, 15000);
  }
}
