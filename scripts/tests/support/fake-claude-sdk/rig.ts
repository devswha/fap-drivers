import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KIT_ENV } from "../../../src/conformance/protocol.ts";
import { spawnChild, type Spawned } from "../../../src/core/process/child.ts";
import type { Preset } from "../../../src/driver-kit/capabilities.ts";
import type {
  HarnessEvent,
  SteerOffer,
  ThreadContext,
  TurnIo,
} from "../../../src/driver-kit/contract.ts";
import { SDK_ENV } from "../../../src/drivers/claude-sdk/load.ts";

export const FAKE_SDK = import.meta.dir;
const FAKE_CLAUDE = join(FAKE_SDK, "claude");

export type Rig = ReturnType<typeof makeRig>;

export const makeRig = () => {
  const base = mkdtempSync(join(tmpdir(), "claude-sdk-"));
  const children: Spawned[] = [];
  const facts = join(base, "facts.ndjson");
  const release = join(base, "release");

  const thread = (preset: Preset, extra: Readonly<Record<string, string>> = {}): ThreadContext => {
    const cwd = join(base, "work");
    mkdirSync(cwd, { recursive: true });
    return {
      thread: "t-claude-sdk",
      binary: FAKE_CLAUDE,
      cwd,
      model: "opus",
      preset,
      add_dirs: [],
      extra_args: [],
      env: {
        PATH: process.env["PATH"],
        HOME: base,
        [SDK_ENV]: FAKE_SDK,
        [KIT_ENV.record]: facts,
        [KIT_ENV.hold]: release,
        ...extra,
      },
      hide: [],
    };
  };

  const io = (interrupted: AbortSignal = new AbortController().signal) => {
    const events: HarnessEvent[] = [];
    const answers: string[] = [];
    const offers: SteerOffer[] = [];
    let wake: (() => void) | undefined;
    let closed = false;
    async function* steers(): AsyncGenerator<SteerOffer> {
      for (;;) {
        const next = offers.shift();
        if (next !== undefined) yield next;
        else if (closed) return;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    }
    const turn: TurnIo = {
      emit: (event) => events.push(event),
      recorded: () => Promise.resolve({ lines: [], stderr: "", steps: [] }),
      record: () => Promise.resolve(),
      session: () => undefined,
      spawn: (command) => {
        const child = spawnChild(command, {
          stdout: join(base, "stdout.ndjson"),
          stderr: join(base, "stderr.log"),
          onLine: () => undefined,
        });
        children.push(child);
        return child;
      },
      interrupted,
      interruptAnswered: () => Promise.resolve(),
      interruptTaken: () => undefined,
      steers: steers(),
      controls: (async function* () {})(),
    };
    const offer = (id: string, text: string): void => {
      offers.push({
        id,
        text,
        ack: () => answers.push(`ack ${id}`),
        refuse: () => answers.push(`refuse ${id}`),
        unknown: () => answers.push(`unknown ${id}`),
      });
      wake?.();
    };
    const close = (): void => {
      closed = true;
      wake?.();
    };
    return { io: turn, events, answers, offer, close };
  };

  const recorded = (kind: string): string[] =>
    existsSync(facts)
      ? readFileSync(facts, "utf8")
          .split("\n")
          .filter((line) => line.includes(`"kind":"${kind}"`))
      : [];

  // Resolves once `check` holds, looked at again on every change in the folder. No clock: bun
  // test's own timeout is the only bound.
  const when = (check: () => boolean): Promise<void> =>
    new Promise((resolve) => {
      const watcher = watch(base, () => {
        if (check()) done();
      });
      function done(): void {
        watcher.close();
        resolve();
      }
      if (check()) done();
    });

  return {
    base,
    release,
    thread,
    io,
    stdin: () => recorded("stdin"),
    launches: () => recorded("launch"),
    when,
    // The core tails a child's stdout file until the child is gone; the folder goes after that.
    dispose: async () => {
      await Promise.all(children.splice(0).map((child) => child.drained));
      rmSync(base, { recursive: true, force: true });
    },
  };
};
