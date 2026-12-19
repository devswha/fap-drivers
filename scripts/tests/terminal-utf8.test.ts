import { expect, test } from "bun:test";
import { join } from "node:path";
import { isRecord } from "../src/core/disk/files.ts";
import { linesOf } from "../src/link/pipe.ts";
import { listenRpc } from "./support/hc-rpc.ts";
import { makeRig } from "./support/rig.ts";

for (const message of ["éclair", "한글", "🌊 wave"]) {
  test(`terminal stdin preserves a split ${message} and drops an unterminated frame`, async () => {
    const rig = makeRig();
    const socket = join(rig.base, "split.sock");
    const sent: unknown[] = [];
    let labels: unknown;
    try {
      const server = await listenRpc(socket, (method, params) => {
        switch (method) {
          case "terminal.run":
            labels = params["labels"];
            return { address: "t1", state: "live" };
          case "terminal.get":
            return { address: "t1", labels, state: "live", status: { state: "idle" } };
          case "terminal.read":
            return { text: "prompt>", complete: true };
          case "terminal.send":
            sent.push(params["text"]);
            return { wait: { ended: true, status: "idle" } };
          default:
            return { ended: true, status: "idle" };
        }
      });
      const bridge = join(import.meta.dir, "../src/bridges/hc-terminal.ts");
      const child = Bun.spawn([process.execPath, bridge, "--", "agent"], {
        env: { HOME: rig.base, PATH: rig.base, HC_SOCKET: socket, FAP_THREAD: "split" },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10000,
      });
      try {
        const write = async (part: string | Uint8Array) => {
          await child.stdin.write(part);
          await child.stdin.flush();
        };
        await write('{"type":"hello","id":"h"}\n');
        const frames = Buffer.from(
          `{"type":"steer","id":"sync"}\n{"type":"prompt","id":"p","message":"${message}"}\n`,
        );
        const cut = frames.indexOf(message) + 1;
        const ids: unknown[] = [];
        for await (const line of linesOf(child.stdout)) {
          const event: unknown = JSON.parse(line);
          if (!isRecord(event)) throw new Error("bad frame");
          if (event["type"] === "ready") await write(frames.subarray(0, cut));
          if (event["type"] === "ack") {
            ids.push(event["id"]);
            // Keep the rest of the character out of the pipe until the first read.
            if (event["id"] === "sync") await write(frames.subarray(cut));
          }
          if (event["type"] === "turn_ended") {
            await write('{"type":"steer","id":"partial"}');
            await child.stdin.end();
          }
        }
        expect(await child.exited).toBe(0);
        expect(ids).toEqual(["sync", "p"]);
        expect(sent).toEqual([message]);
      } finally {
        if (child.exitCode === null) child.kill();
        await child.exited;
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      rig.dispose();
    }
  }, 15000);
}
