import { homedir, tmpdir } from "node:os";
import { LEVELS, type Capabilities } from "../driver-kit/capabilities.ts";
import type {
  Conversation,
  Driver,
  ThreadContext,
  TurnInput,
  TurnIo,
} from "../driver-kit/contract.ts";
import { openOnCli } from "../driver-kit/relay-cli.ts";
import { stepped, takenOf, type Baseline } from "../driver-kit/relay-record.ts";
import {
  ITEM_FLOOR_SINCE,
  MESSAGES_SINCE,
  releasedSince,
  settleCut,
  SHIPPED_GATES,
} from "../driver-kit/relay-recover.ts";
import { closeSession, interruptIdle, reconfigure, withRelay } from "../driver-kit/omo-control.ts";
import { withInterrupt } from "../driver-kit/relay-interrupt.ts";
import { collect, deviceOf, ERROR, scoped } from "../driver-kit/relay-turn.ts";
import { openRelay, placeFor, type Answer, type Relay } from "../driver-kit/relay-sdk.ts";
import {
  baselineOf,
  bareOf,
  readReach,
  resolveDevice,
  selfDevice,
  sendStep,
  type Reach,
  type Turn,
} from "../driver-kit/relay-steps.ts";
import { asText, isRecord } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";
import { threadIdOf } from "../device/tools-port.ts";

// The harness id `omo`: an omo session on a device of the account, this machine included, driven
// through the account relay with omo's thread SDK, loaded in the runner. Nothing is installed on
// the device: the runner stays here. Every step that may change the session is recorded by the
// runner itself (relay-record.ts), so a new runner knows what a dead one sent, and says it does
// not know where omo gives it no way to tell (relay-recover.ts).

const capabilities: Capabilities = {
  steer: true,
  resume: true,
  fork: false,
  structured_output: "prompted",
  usage: "none",
  presets: ["full-access", "auto", "accept-edits", "read-only"],
  reasoning: LEVELS,
  handover: "native",
  models: "free",
  placement: "relay",
};

const openArgs = (thread: ThreadContext, turn: TurnInput): string[] => [
  "remote",
  "open",
  deviceOf(thread),
  "--project",
  thread.cwd,
  "--model",
  turn.model,
  ...(turn.reasoning === undefined ? [] : ["--thinking", turn.reasoning]),
  "--permission-preset",
  thread.preset,
  ...thread.extra_args,
  "--json",
];

const open = (thread: ThreadContext, turn: TurnInput, io: TurnIo, relay: Relay, key: string) =>
  stepped(io, "open", key, () =>
    // The thread SDK's create takes no free arguments: a thread that has them opens on the CLI
    // (relay-cli.ts names the missing capability).
    thread.extra_args.length > 0
      ? openOnCli(
          io,
          { binary: thread.binary, cwd: tmpdir(), env: thread.env },
          openArgs(thread, turn),
        )
      : relay.call("thread_create", {
          device: deviceOf(thread),
          cwd: thread.cwd,
          model: turn.model,
          ...(turn.reasoning === undefined ? {} : { reasoning: turn.reasoning }),
          permission_preset: thread.preset,
          idempotency_key: key,
        }),
  );

const sessionOf = (answer: unknown): string | undefined => {
  if (!isRecord(answer) || answer["kind"] !== "ok") return undefined;
  const json = isRecord(answer["json"]) ? answer["json"] : answer;
  const id = threadIdOf(json);
  return id === undefined ? undefined : bareOf(id);
};

const failed = (answer: Answer): string =>
  answer.kind === "error" ? answer.error.message : "omo answered no session";

// The parent pointer heads the message only while the thread has no session, since a relay
// session has no flag for it.
const headed = (thread: ThreadContext, message: string, opened: boolean): string =>
  opened || thread.context === undefined ? message : `${thread.context}\n\n${message}`;

const conversation = (thread: ThreadContext): Conversation => {
  let ref = thread.session?.id;
  let relay: Promise<Relay> | undefined;
  const relayOf = (): Promise<Relay> =>
    (relay ??= openRelay(placeFor(thread.binary, thread.env, thread.env["HOME"] ?? homedir())));
  const keyOf = (turn: TurnInput): string => `fap-drivers/${thread.thread}/${turn.turn_id}`;
  const turnOf = async (
    turn: TurnInput,
    io: TurnIo,
    id: string,
    sent: string,
    baseline: Baseline,
  ): Promise<Turn> => ({
    ref: id,
    target: scoped(thread, id),
    sent: [sent],
    io,
    relay: await relayOf(),
    key: keyOf(turn),
    baseline,
    reach: baseline.reach ?? "window",
  });
  // threads.messages reads a long turn whole, from MESSAGES_SINCE, on this machine's own device
  // only: the leg to another device is not measured yet, so there omo's read window stays.
  const reachOf = async (live: Relay): Promise<Reach> => {
    if (!releasedSince(live.version, MESSAGES_SINCE)) return "window";
    const devices = await live.devices();
    return devices.some((device) => device.self && device.id === deviceOf(thread))
      ? "messages"
      : "window";
  };
  return {
    run: async (turn, io) => {
      io.interruptTaken();
      const key = keyOf(turn);
      const message = headed(thread, turn.message, ref !== undefined);
      if (ref === undefined) {
        const opened = await open(thread, turn, io, await relayOf(), `${key}/open`);
        const id = sessionOf(opened);
        if (id === undefined) return ERROR(failed(opened));
        ref = id;
        io.session({ id });
      }
      // What the session holds before the send is how its own item is told from an earlier
      // identical one (relay-steps.ts baselineOf); a session that cannot be read is not sent to.
      // Without an item floor the count is over the range the answer read covers (readReach).
      const live = await relayOf();
      const floor = releasedSince(live.version, ITEM_FLOOR_SINCE);
      const target = scoped(thread, ref);
      const reach = floor ? "window" : await reachOf(live);
      const before = floor
        ? await live.call("thread_read", { thread: target, all_scope: true })
        : await readReach({ relay: live, target, reach });
      if (before.kind === "error") return ERROR(before.error.message);
      const baseline = baselineOf(before.json, [message], floor, reach);
      const steps = await turnOf(turn, io, ref, message, baseline);
      const sending = await withInterrupt(steps, sendStep(steps, "send", `${key}/send`, message));
      if ("stopped" in sending) return sending.stopped;
      if (sending.polled.kind === "error") return ERROR(sending.polled.error.message);
      return collect(thread, steps);
    },
    // The runner's own record says what the dead runner did: a send that never left it is lost
    // (nothing reached the session), an answered one is collected, and one cut off on its way is
    // settled from the session itself (relay-recover.ts).
    recover: async (turn, io) => {
      io.interruptTaken();
      const { steps } = await io.recorded();
      const opened = takenOf(steps, "open");
      ref ??= opened.kind === "answered" ? sessionOf(opened.answer) : undefined;
      const taken = takenOf(steps, "send");
      if (ref === undefined || taken.kind === "never") return undefined;
      // A send recorded with nothing that tells its own item from an earlier one is uncertain.
      const { baseline } = taken;
      if (baseline.after === undefined && baseline.matches === undefined) {
        io.emit({ type: "notice", text: "delivery uncertain: the send recorded no baseline" });
        return undefined;
      }
      const message = headed(thread, turn.message, opened.kind === "never");
      const recovering = await turnOf(turn, io, ref, message, baseline);
      if (taken.kind === "cut") {
        const settled = await settleCut(recovering, taken.key, message, SHIPPED_GATES);
        if (settled.kind === "lost") return undefined;
        if (settled.kind === "refused") return ERROR(settled.message);
        return collect(thread, recovering);
      }
      const { answer } = taken;
      if (isRecord(answer) && answer["kind"] === "error") {
        const error = isRecord(answer["error"]) ? answer["error"] : {};
        return ERROR(asText(error["message"]) ?? "omo refused the send");
      }
      return collect(thread, recovering);
    },
    close: async () => {
      if (relay !== undefined) await (await relay).dispose();
    },
  };
};

// Without a device the thread runs on this machine, which the relay lists as its own device, so
// only then is the cwd a folder here.
const prepare: Driver["prepare"] = async (params, host) => {
  const binary = params.binary ?? host.which("omo");
  if (binary === undefined) {
    throw new Refusal("harness_unavailable", "The omo binary was not found on this machine.");
  }
  // The SDK's create already read the relay roster for this device (core/create/create-plan.ts).
  const observation = params.relay_device;
  if (observation) {
    if (!observation.online)
      throw new Refusal("device_unavailable", `Device ${observation.id} is offline.`, {
        details: { device: observation.id },
      });
    return { cwd_local: observation.self, device: observation.id };
  }
  const devices = await withRelay(binary, host, (relay) => relay.devices()).catch(
    (error: unknown) => {
      if (!(error instanceof Refusal) || error.body.code === "harness_unavailable") throw error;
      throw new Refusal("device_unavailable", error.message, {
        next_action:
          error.body.next_action ??
          "Check `omo remote status`; the device service may not be connected.",
        details: { code: error.body.code },
      });
    },
  );
  return params.device === undefined
    ? { cwd_local: true, device: selfDevice(devices) }
    : { cwd_local: false, device: resolveDevice(devices, params.device) };
};

export const driver = (): Driver => ({
  id: "omo",
  contract_version: 1,
  label: "omo (through the account relay)",
  capabilities,
  default_model: "anthropic/claude-opus-5-5",
  scrub_env: ["PI_*", "SENPI_*", "OMO_*"],
  locate: (host) => host.which("omo"),
  open: conversation,
  interrupt_scope: "session",
  prepare,
  interrupt_idle: interruptIdle,
  close_thread: closeSession,
  reconfigure,
});
