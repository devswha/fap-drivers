import { join } from "node:path";
import { terminalName } from "../bridges/terminal-name.ts";
import { LEVELS, PRESETS, type Capabilities } from "./capabilities.ts";
import {
  CONTRACT_VERSION,
  type Driver,
  type DriverKit,
  type Host,
  type ThreadContext,
} from "./contract.ts";
import { contextFirst } from "./context-first.ts";
import { ackOf, outcomeOf, promptAck, reduce, steerAck, type Fap } from "./fap-frames.ts";
import { FAP_VERSION, type FapSpec } from "./fap-spec.ts";
import type { Frame, RpcSpec } from "./specs.ts";

const which = (host: Host, program: string): string | undefined =>
  program.includes("/") ? (Bun.file(program).size > 0 ? program : undefined) : host.which(program);

/** The herdr-core bridge (bridges/hc-terminal.ts) that speaks FAP for an agent in a terminal. */
const endTerminal = async (thread: string, host: Host): Promise<void> => {
  const hc = host.which("hc");
  if (hc === undefined) return;
  for (const verb of ["kill", "rm"]) {
    const child = Bun.spawn([hc, verb, terminalName(thread)], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    await child.exited;
  }
};

export const TERMINAL_BRIDGE = join(import.meta.dir, "..", "bridges", "hc-terminal.ts");

const capabilitiesOf = (spec: FapSpec): Capabilities => ({
  steer: spec.wire === "fap" && spec.steer === true,
  // A terminal agent keeps its conversation in its terminal, which outlives every runner.
  resume: spec.wire === "terminal" || spec.resume === true,
  fork: false,
  structured_output: "prompted",
  usage: spec.wire === "fap" ? (spec.usage ?? "tokens") : "none",
  presets: [...PRESETS],
  reasoning: [...LEVELS],
  handover: "native",
  models: "free",
  placement: "local",
});

/** The driver a spec file describes: either wire runs as one FAP child per runner. */
export const fapDriver = (spec: FapSpec, kit: DriverKit): Driver => {
  const [program = "", ...args] = spec.command;
  const identity = {
    id: spec.id,
    contract_version: CONTRACT_VERSION,
    label: spec.label,
    capabilities: capabilitiesOf(spec),
    default_model: spec.default_model ?? "default",
    locate: (host: Host): string | undefined => {
      const agent = which(host, program);
      if (agent === undefined) return undefined;
      if (spec.wire === "fap") return agent;
      // The bridge is a bun script; the bun on PATH runs it, as it runs the turn runner.
      return host.which("hc") === undefined ? undefined : (host.which("bun") ?? undefined);
    },
  } as const;
  const rpc: RpcSpec<Fap> = {
    ...identity,
    command: (thread, ref) => ({
      argv: spec.wire === "fap" ? args : [TERMINAL_BRIDGE, "--", ...spec.command],
      env: {
        ...spec.env,
        FAP_VERSION: String(FAP_VERSION),
        FAP_THREAD: thread.thread,
        FAP_MODEL: thread.model,
        FAP_PRESET: thread.preset,
        ...(thread.reasoning === undefined ? {} : { FAP_REASONING: thread.reasoning }),
        ...(ref === undefined ? {} : { FAP_SESSION: ref.id }),
        ...(ref?.file === undefined ? {} : { FAP_SESSION_FILE: ref.file }),
      },
    }),
    ready: (id) => ({
      probe: { type: "hello", id, fap: FAP_VERSION },
      read: (frame) => frame["type"] === "ready" && frame["id"] === id,
    }),
    init: (_turn, id) => ({ id, text: "" }),
    reduce,
    session: (state) => state.session,
    prompt: (turn, id) => ({
      send: { type: "prompt", id, turn_id: turn.turn_id, message: turn.message },
      ack: (frame) => {
        const ack = ackOf(frame, id);
        return ack === undefined ? undefined : promptAck(ack);
      },
    }),
    ...(identity.capabilities.steer
      ? {
          steer: (message: { readonly id: string; readonly text: string }) => ({
            send: { type: "steer", id: message.id, message: message.text },
            ack: (frame: Frame) => {
              const ack = ackOf(frame, message.id);
              return ack === undefined ? undefined : steerAck(ack);
            },
          }),
        }
      : {}),
    abort: () => ({ type: "abort" }),
    settled: (_state, frame) => frame["type"] === "turn_ended",
    finish: (state) => Promise.resolve(outcomeOf(state)),
  };
  // The thread's context goes in front of the first message, as for every native handover.
  const driver = kit.rpcDriver(rpc);
  const open = contextFirst(driver.open);
  return {
    ...identity,
    ...(spec.wire === "terminal"
      ? {
          env_to_agent: false,
          close_thread: (thread: ThreadContext, host: Host) => endTerminal(thread.thread, host),
        }
      : {}),
    open,
  };
};
