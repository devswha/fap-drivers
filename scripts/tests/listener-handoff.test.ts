import { expect, test } from "bun:test";
import { mkdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { TurnId } from "../src/core/primitives/ids.ts";
import { openControls } from "../src/core/requests/controls.ts";
import { bellSocket } from "../src/core/thread-store/inbox-bell.ts";
import { openInbox } from "../src/core/turn-runner/inbox.ts";
import { makeRig } from "./support/rig.ts";

for (const bell of ["controls", "inbox"] as const) {
  const open = (threadDir: string, turn: TurnId) =>
    bell === "controls"
      ? openControls({ threadDir, turn })
      : openInbox({
          threadDir,
          target: turn,
          model: "m1",
          accepts: () => true,
          onApplied: () => undefined,
        });

  test(`replaying ${bell} close leaves the next turn reachable`, async () => {
    const rig = makeRig();
    try {
      const dir = await rig.thread({ mode: "rpc" });
      await rig.queue(dir, "first");
      const previous = open(dir, TurnId("t0001"));
      await previous.close();
      const next = open(dir, TurnId("t0002"));
      try {
        const pointer = bellSocket(dir, bell);
        expect(pointer).toBeDefined();
        await previous.close();
        expect(bellSocket(dir, bell)).toBe(pointer);
      } finally {
        await next.close();
      }
    } finally {
      rig.dispose();
    }
  });

  test(`concurrent ${bell} closes join even a failed drain`, async () => {
    const rig = makeRig();
    try {
      const dir = await rig.thread({ mode: "rpc" });
      await rig.queue(dir, "first");
      const listener = open(dir, TurnId("t0001"));
      const path = join(dir, "turns", `.${bell}`);
      unlinkSync(path);
      mkdirSync(path);
      const first = listener.close();
      const second = listener.close();
      const results = await Promise.allSettled([first, second]);
      rmdirSync(path);
      expect(results[0]?.status).toBe("rejected");
      expect(second).toBe(first);
      expect(listener.close()).toBe(first);
    } finally {
      rig.dispose();
    }
  });
}
