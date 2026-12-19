import { expect, test } from "bun:test";
import { join } from "node:path";
import { isRecord } from "../src/core/disk/files.ts";
import { linesOf } from "../src/link/pipe.ts";
import { listenRpc } from "./support/hc-rpc.ts";
import { makeRig } from "./support/rig.ts";

const checkIn = { ended: false, reason: "timeout", status: "working" };
const done = { ended: true, reason: "status", status: "done" };
const lost = { ended: true, reason: "exit", status: "idle", exit_code: 7 };
for (const interactive of [false, true]) {
  for (const [name, waits, expected] of [
    ["process loss at send", [lost], "error"],
    [
      "signal after timeout",
      [checkIn, { ended: true, reason: "exit", status: "done", signal: 9 }],
      "error",
    ],
    [
      "output before completion",
      [{ ended: true, reason: "output", status: "idle" }, done],
      "success",
    ],
    ["unrecognized end reason", [{ ended: true, reason: "unknown", status: "idle" }], "error"],
    ["malformed second wait", [checkIn, { status: "done" }], "error"],
    ["missing status", [{ ended: true, reason: "status" }], "error"],
    ["still working", [{ ended: true, reason: "status", status: "working" }], "error"],
    [
      "wake before startup",
      [
        { ended: true, reason: "not_started", status: "idle" },
        { ended: true, reason: "message", status: "working" },
        done,
      ],
      "success",
    ],
    ["check-in followed by completion", [checkIn, done], "success"],
  ] as const) {
    test(`terminal completion: ${name} (interactive=${interactive})`, async () => {
      const rig = makeRig();
      const socket = join(rig.base, "wait.sock");
      let labels: unknown;
      let sends = 0;
      let replies = 0;
      const ready = { ended: true, reason: "status", status: "idle" };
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
              sends += 1;
              return { wait: waits[replies++] };
            case "terminal.wait":
              return sends === 0 ? ready : (waits[replies++] ?? done);
            default:
              throw new Error(method);
          }
        });
        const bridge = join(import.meta.dir, "../src/bridges/hc-terminal.ts");
        const child = Bun.spawn(
          [process.execPath, bridge, ...(interactive ? ["--interactive"] : []), "--", "agent"],
          {
            env: { HOME: rig.base, PATH: rig.base, HC_SOCKET: socket, FAP_THREAD: "wait" },
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
            timeout: 10000,
          },
        );
        try {
          const endings: unknown[] = [];
          await child.stdin.write('{"type":"hello","id":"h"}\n');
          await child.stdin.flush();
          for await (const line of linesOf(child.stdout)) {
            const frame: unknown = JSON.parse(line);
            if (!isRecord(frame)) throw new Error("bad frame");
            if (frame["type"] === "ready") {
              await child.stdin.write('{"type":"prompt","id":"p","message":"hello"}\n');
              await child.stdin.end();
            }
            if (frame["type"] === "turn_ended") endings.push(frame["status"]);
          }
          expect(await child.exited).toBe(0);
          expect(sends).toBe(1);
          expect(replies).toBe(waits.length);
          expect(endings).toEqual([expected]);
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
}
