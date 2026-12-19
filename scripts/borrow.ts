// This entry point is for the local terminal owner. No terminal selector or
// permission to control the terminal is accepted over the FAP wire.
import { resolve } from "node:path";
import {
  bind,
  BORROWED,
  identity,
  available,
  type Selection,
  type TerminalOwner,
} from "./src/bridges/borrowed-terminal.ts";
import { deviceCalls } from "./src/device/client.ts";
import { LOCAL } from "./src/device/reach.ts";
import { Refusal } from "./src/core/primitives/result.ts";
import type { Harness } from "./sdk.ts";

export type { Selection, TerminalOwner };
export type BorrowOptions = {
  readonly permission_preset: "full-access";
  readonly requests: "wait";
  readonly selected: Selection;
  readonly owner: TerminalOwner;
};

export async function borrowTerminal(client: Harness, options: BorrowOptions) {
  const { permission_preset, requests, owner } = options;
  const selected = structuredClone(options.selected);
  const { core_id, harness } = selected;
  const { settings } = client;
  const lifetime = settings.client?.signal();
  const target = selected.terminal;
  const pin = identity(target);
  const conversation = selected.conversation;
  const address = target.address;
  const cwd = target.foreground?.cwd ?? target.cwd;
  if (
    !lifetime ||
    !core_id.trim() ||
    !available(target) ||
    !["agy", "claude", "codex"].includes(harness) ||
    permission_preset !== "full-access" ||
    requests !== "wait" ||
    !conversation.trim() ||
    !/^t[0-9a-z]+$/.test(address) ||
    target.state !== "live" ||
    !Number.isSafeInteger(target.created_ms) ||
    !target.pid ||
    target.labels["fap.thread"] ||
    target.labels["fap.instance"] ||
    resolve(cwd) !== settings.workspace ||
    typeof owner.dispatch !== "function"
  )
    throw new Refusal(
      "invalid_arguments",
      "Select one local terminal in this workspace with its native permissions.",
    );
  const current = await owner.inspect();
  if (
    lifetime.aborted ||
    !current ||
    current.core_id !== core_id ||
    current.harness !== harness ||
    current.conversation !== conversation ||
    identity(current.terminal) !== pin ||
    current.terminal.state !== "live" ||
    current.terminal.labels["fap.thread"] ||
    current.terminal.labels["fap.instance"] ||
    !available(current.terminal)
  )
    throw new Refusal(
      "scope_denied",
      "Check the selected conversation and terminal before borrowing.",
    );
  let dir: string | undefined;
  const local = deviceCalls(
    {
      ...settings,
      borrowTerminal: (path) => {
        dir = path;
      },
    },
    LOCAL,
    true,
  );
  const made = await local.thread_create({
    harness,
    surface: "terminal-interactive",
    permission_preset,
    requests,
    cwd,
    parent: "none",
    handover: "none",
    writes: ["hc-terminal/" + encodeURIComponent(core_id) + "/" + address],
  });
  if (made.kind === "error") throw new Refusal(made.error.code, made.error.message, made.error);
  const { thread, surface } = made.thread;
  const close = () => client.here.thread_close({ thread, force: true });
  if (lifetime.aborted || !dir || surface !== BORROWED) {
    await close();
    throw new Refusal("scope_denied", "Borrowed terminal unavailable.");
  }
  const binding = bind(settings, thread, dir, selected, owner);
  if (!(await binding.ready())) {
    await binding.release();
    await close();
    throw new Refusal("scope_denied", "The selection changed during setup.");
  }
  return {
    thread,
    release: async () => {
      await binding.release();
      return close();
    },
  };
}
