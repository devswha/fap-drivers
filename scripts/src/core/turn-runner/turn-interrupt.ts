import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import type { InterruptAnswer } from "../../driver-kit/contract.ts";
import { signalGroup } from "../process/group-ending.ts";
import { now, writeJson } from "../disk/files.ts";
import { watchPaths } from "../disk/tail.ts";
import { turnFiles } from "../thread-store/turns.ts";
import { type TurnJob } from "./turn-result.ts";

// The marker is checked when the watch is armed and on every change of the turn folder, so an
// interrupt that lands right after the spawn is never missed. The group is killed when the
// harness has not ended the turn within the grace period.
// An interrupt the harness answered without ending the turn is written for its interrupter, its
// marker removed and its escalation dropped; the next interrupt aborts a fresh signal.
export const armInterrupt = (job: TurnJob) => {
  const { lifetime } = job;
  const files = turnFiles(lifetime.threadDir, job.request.turn_id);
  const marker = files.interrupt;
  const changes = watchPaths([files.dir]);
  let controller = new AbortController();
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let watching = true;
  // A driver that takes the turn's interrupts answers each itself: no escalation is ever armed.
  let owned = false;
  const fire = (): void => {
    if (controller.signal.aborted || !existsSync(marker)) return;
    controller.abort();
    if (owned) return;
    escalation = setTimeout(() => {
      for (const child of lifetime.children) signalGroup(child.pid, "SIGKILL");
    }, lifetime.killAfterMs);
  };
  const loop = async (): Promise<void> => {
    for (;;) {
      if (!watching) return;
      fire();
      await changes.next();
    }
  };
  const looping = loop();
  return {
    signal: (): AbortSignal => controller.signal,
    taken: (): void => {
      owned = true;
      clearTimeout(escalation);
    },
    answered: async (answer: InterruptAnswer): Promise<void> => {
      clearTimeout(escalation);
      // The caller can retry as soon as it sees the answer. Never remove a
      // marker after publication: it may already belong to the next request.
      await rm(marker, { force: true });
      controller = new AbortController();
      await writeJson(files.interrupt_answer, { ...answer, at: now() });
    },
    check: fire,
    disarm: async (): Promise<void> => {
      watching = false;
      changes.close();
      clearTimeout(escalation);
      await looping;
    },
  };
};
