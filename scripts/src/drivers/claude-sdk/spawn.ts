import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import { signalGroup } from "../../core/process/group-ending.ts";
import type { ChildHandle, SpawnCommand } from "../../driver-kit/contract.ts";
import type { ErrorListener, ExitListener, SdkSpawned, SdkSpawnOptions } from "./load.ts";

// The SDK starts Claude Code through `spawnClaudeCodeProcess`. Handing it the core's child keeps
// the process in a group the core owns and its stdout in the turn's raw record, as every other
// surface's child is.

export const spawnCommand = (options: SdkSpawnOptions, cwd: string): SpawnCommand => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env)) if (value !== undefined) env[key] = value;
  return {
    argv: [options.command, ...options.args],
    scope: "conversation",
    cwd: options.cwd ?? cwd,
    env,
    stdin: { kind: "pipe" },
  };
};

const groupSignal = (signal: NodeJS.Signals): "SIGINT" | "SIGTERM" | "SIGKILL" =>
  signal === "SIGINT" || signal === "SIGKILL" ? signal : "SIGTERM";

export const adaptChild = (child: ChildHandle, abort: AbortSignal): SdkSpawned => {
  const events = new EventEmitter();
  let exitCode: number | null = null;
  let killed = false;
  void child.exited.then((exit) => {
    exitCode = exit.code;
    events.emit("exit", exit.code, exit.signal);
  });
  const kill = (signal: NodeJS.Signals): boolean => {
    killed = true;
    signalGroup(child.pid, groupSignal(signal));
    return true;
  };
  abort.addEventListener("abort", () => kill("SIGTERM"), { once: true });
  async function* lines(): AsyncGenerator<string> {
    for await (const line of child.lines) yield `${line}\n`;
  }
  const stdin = new Writable({
    write: (chunk: unknown, _encoding, done) => {
      child.stdin?.write(String(chunk));
      done();
    },
    final: (done) => {
      child.stdin?.end();
      done();
    },
  });
  return {
    stdin,
    stdout: Readable.from(lines()),
    get killed() {
      return killed;
    },
    get exitCode() {
      return exitCode;
    },
    kill,
    on(event: "exit" | "error", listener: ExitListener | ErrorListener) {
      events.on(event, listener);
    },
    once(event: "exit" | "error", listener: ExitListener | ErrorListener) {
      events.once(event, listener);
    },
    off(event: "exit" | "error", listener: ExitListener | ErrorListener) {
      events.off(event, listener);
    },
  };
};
