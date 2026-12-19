import { join } from "node:path";
import { endTerminal } from "../bridges/terminal-owner.ts";
import { bunBinary } from "../core/env-secrets/env.ts";
import { existingHcSocket } from "../core/fleet/hc-socket.ts";
import { LEVELS, PRESETS, type Capabilities } from "./capabilities.ts";
import {
  CONTRACT_VERSION,
  type Driver,
  type DriverKit,
  type Env,
  type Host,
  type ThreadContext,
} from "./contract.ts";
import { contextFirst } from "./context-first.ts";
import { ackOf, outcomeOf, promptAck, reduce, steerAck, type Fap } from "./fap-frames.ts";
import { agentAt, FAP_VERSION, type FapSpec, envSecrets } from "./fap-spec.ts";
import type { Frame, RpcSpec } from "./specs.ts";

export const which = (host: Host, program: string): string | undefined =>
  program.includes("/") ? (Bun.file(program).size > 0 ? program : undefined) : host.which(program);

export const TERMINAL_BRIDGE = join(import.meta.dir, "..", "bridges", "hc-terminal.ts");

export type Launch = { readonly program?: string; readonly argv: string[] };

/** How a spec's command runs as the thread's binary: the agent itself, or its interpreter. */
export const launchOf = (
  command: readonly string[],
  thread: Pick<ThreadContext, "binary" | "env">,
): Launch => {
  const at = agentAt(command);
  const [first = "", ...rest] = command.with(at, thread.binary);
  if (at === 0) return { argv: rest };
  return { program: Bun.which(first, { PATH: thread.env["PATH"] ?? "" }) ?? first, argv: rest };
};

const capabilitiesOf = (spec: FapSpec): Capabilities => ({
  steer: spec.wire === "fap" && spec.steer === true,
  // A terminal agent keeps its conversation in its terminal, which outlives every runner.
  resume: spec.wire === "terminal" || spec.resume === true,
  fork: false,
  structured_output: "prompted",
  usage: spec.wire === "fap" ? (spec.usage ?? "tokens") : "none",
  // The terminal bridge cannot answer a dialog and hands the agent no preset or level.
  presets: spec.wire === "fap" ? [...PRESETS] : ["full-access"],
  reasoning: spec.wire === "fap" ? [...LEVELS] : [],
  handover: "native",
  models: "free",
  placement: "local",
  // The terminal bridge sees the agent's answer, never its tool calls.
  ...(spec.wire === "terminal" ? { tool_calls_unreported: true } : {}),
});

/** The driver a spec file describes: either wire runs as one FAP child per runner. */
export const fapDriver = (spec: FapSpec, kit: DriverKit, interactive = false): Driver => {
  // The thread's binary is the agent's own, so harnesses() reports it and a caller's `bins` entry
  // names it; an interpreter or the bridge only runs it.
  const at = agentAt(spec.command);
  const interpreter = at === 0 ? undefined : spec.command[0];
  const identity = {
    id: spec.id,
    contract_version: CONTRACT_VERSION,
    label: spec.label,
    capabilities: interactive
      ? { ...capabilitiesOf(spec), interactive_terminal: true as const, add_dirs: false as const }
      : capabilitiesOf(spec),
    default_model: spec.default_model ?? "default",
    hidden_env: envSecrets(spec),
    locate: (host: Host): string | undefined => {
      const agent = which(host, spec.command[at] ?? "");
      if (agent === undefined) return undefined;
      if (interpreter !== undefined && which(host, interpreter) === undefined) return undefined;
      if (spec.wire === "fap") return agent;
      // The bridge is a bun script; the bun on PATH runs it, as it runs the turn runner.
      const hasHc =
        existingHcSocket(host.env, host.home) !== undefined || host.which("hc") !== undefined;
      return !hasHc || host.which("bun") === undefined ? undefined : agent;
    },
  } as const;
  const launch = (thread: ThreadContext): Launch => {
    if (spec.wire !== "terminal") return launchOf(spec.command, thread);
    const [first = "", ...rest] = spec.command.with(at, thread.binary);
    const mode = thread.session === undefined ? "--interactive" : "--interactive-resume";
    return {
      program: bunBinary(),
      argv: [TERMINAL_BRIDGE, ...(interactive ? [mode] : []), "--", first, ...rest],
    };
  };
  // A terminal outlives its bridge. A FAP process without a session starts fresh.
  const wire = fapWire(identity, launch, spec.env ?? {}, spec.wire === "terminal");
  const open =
    spec.wire === "terminal"
      ? contextFirst(kit.rpcDriver(wire).open)
      : kit.rpcDriver({ ...wire, context_per_child: true }).open;
  return {
    ...identity,
    ...(spec.wire === "terminal"
      ? {
          env_to_agent: false,
          close_thread: (thread: ThreadContext, host: Host) => endTerminal(thread, host),
        }
      : {}),
    open,
  };
};

/**
 * One FAP child per runner, launched as `launch` says, with the thread's settings in the FAP
 * environment beside `env`: the wire of every spec file, and of a built-in bridge that speaks it.
 */
export const fapWire = (
  identity: Omit<Driver, "open">,
  launch: (thread: ThreadContext) => Launch,
  env: Env,
  terminal = false,
): RpcSpec<Fap> => ({
  ...identity,
  command: (thread, ref) => ({
    ...launch(thread),
    env: {
      ...env,
      FAP_VERSION: String(FAP_VERSION),
      FAP_THREAD: thread.thread,
      ...(terminal
        ? {
            FAP_TERMINAL_DIR: thread.thread_dir,
            FAP_TERMINAL_RESUME: ref === undefined ? "0" : "1",
          }
        : {}),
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
  init: (turn, id) => ({ id, turn_id: turn.turn_id, acked: false, text: "" }),
  reduce,
  session: (state) => state.session,
  prompt: (turn, id) => ({
    send: {
      type: "prompt",
      id,
      turn_id: turn.turn_id,
      message: turn.message,
      // The blocks go along only when one of them is more than text: `message` already says the rest.
      ...(turn.content?.some((block) => block.type !== "text") === true
        ? { content: turn.content }
        : {}),
    },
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
  // The turn's own turn_ended, as reduce took it: a dropped late frame settles nothing.
  settled: (state) => state.ended !== undefined,
  finish: (state) => {
    const outcome = outcomeOf(state);
    // Only the bundled interactive bridge can attest to an abort before typing. Preserve the
    // first turn's activation header for the next prompt in that case.
    const held =
      identity.capabilities.interactive_terminal &&
      outcome.status === "interrupted" &&
      state.ended?.["undispatched"] === true;
    return Promise.resolve(held ? { ...outcome, undispatched: true } : outcome);
  },
});
