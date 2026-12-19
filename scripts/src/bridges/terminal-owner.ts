// The short hc name is useful to people, but another thread or program can already hold it.
// Only the address returned at creation, with the two labels still in place, names our agent.
import { join } from "node:path";
import { createExclusive, isRecord, readJson, type Json } from "../core/disk/files.ts";
import { hcTerminalGet, hcTerminalKill, hcTerminalRm } from "../core/fleet/hc-client.ts";
import { existingHcSocket } from "../core/fleet/hc-socket.ts";
import type { Host, ThreadContext } from "../driver-kit/contract.ts";
import { json, type Hc } from "./terminal-start.ts";

type Owner = {
  readonly ownership: "owned";
  readonly thread: string;
  readonly terminal_id: string;
  readonly instance_id: string;
};
const pathOf = (dir: string) => join(dir, "terminal-owner.json");
const address = (id: unknown): id is string => typeof id === "string" && /^t[0-9a-z]+$/.test(id);

const readOwner = async (dir: string, thread: string): Promise<Owner | undefined> => {
  const row = await readJson(pathOf(dir));
  if (row === undefined) return undefined;
  const terminal_id = row["terminal_id"];
  const instance_id = row["instance_id"];
  if (
    row["ownership"] !== "owned" ||
    row["thread"] !== thread ||
    !address(terminal_id) ||
    typeof instance_id !== "string" ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(instance_id)
  )
    throw new Error("Invalid terminal owner record.");
  return { ownership: "owned", thread, terminal_id, instance_id };
};

const matches = (row: Json, owner: Owner): boolean => {
  const labels = row["labels"];
  return (
    row["address"] === owner.terminal_id &&
    isRecord(labels) &&
    labels["fap.thread"] === owner.thread &&
    labels["fap.instance"] === owner.instance_id
  );
};

/** A read never starts hc. Only a fresh match on this host can add a reference to a view. */
export const liveTerminal = async (dir: string, thread: string, host: Host) => {
  try {
    const owner = await readOwner(dir, thread);
    if (owner === undefined) return undefined;
    const socket = existingHcSocket(host.env, host.home);
    if (socket === undefined) return undefined;
    const row = await hcTerminalGet(socket, owner.terminal_id, AbortSignal.timeout(1000));
    if (row["state"] !== "live" || !matches(row, owner)) return undefined;
    return {
      provider: "herdr-core",
      ownership: "owned",
      terminal_id: owner.terminal_id,
      instance_id: owner.instance_id,
    } as const;
  } catch {
    // A stale receipt or unreachable core does not make the transcript unavailable.
    return undefined;
  }
};

const refused = {
  code: 1,
  out: "This thread cannot verify its terminal. Check the terminal in hc.",
};

/** Pin this bridge to one launch. Every read, send and interrupt checks the pinned instance again. */
export const verifiedHc = (
  thread: string,
  dir: string | undefined,
  raw: Hc,
  resume = false,
): Hc => {
  let owner: Owner | undefined;
  let loaded = false;
  return async (verb, ...args) => {
    try {
      if (!loaded) {
        owner = dir === undefined ? undefined : await readOwner(dir, thread);
        loaded = true;
      }
      if (verb === "run") {
        // hc enforces unique live names. A collision must fail here without adopting that program.
        if (owner !== undefined || resume) return refused;
        const instance_id = Bun.randomUUIDv7();
        const started = await raw(
          "run",
          "--json",
          "--label",
          `fap.thread=${thread}`,
          "--label",
          `fap.instance=${instance_id}`,
          ...args,
        );
        if (started.code !== 0) return started;
        const terminal_id = json(started.out)["address"];
        if (!address(terminal_id)) return refused;
        const created: Owner = { ownership: "owned", thread, terminal_id, instance_id };
        if (dir !== undefined && !(await createExclusive(pathOf(dir), created))) return refused;
        owner = created;
        return started;
      }
      if (owner === undefined || verb === undefined) return refused;
      const current = await raw("get", owner.terminal_id, "--json");
      const row = json(current.out);
      if (current.code !== 0 || row["state"] !== "live" || !matches(row, owner)) return refused;
      if (verb === "get") return current;
      // The bridge passes the send target after --, and the others as the first word.
      const index = verb === "send" ? args.indexOf("--") + 1 : 0;
      return await raw(verb, ...args.with(index, owner.terminal_id));
    } catch {
      return refused;
    }
  };
};

const command = async (host: Host, verb: string, id: string): Promise<Json> => {
  const bin = host.which("hc");
  if (bin === undefined) return {};
  const child = Bun.spawn([bin, verb, "--json", id], {
    env: host.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 5000,
  });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return code === 0 ? json(out) : {};
};

/** Never kill or remove an unrelated terminal, even if the old name or address was reused. */
export const endTerminal = async (thread: ThreadContext, host: Host): Promise<void> => {
  if (thread.thread_dir === undefined) return;
  const owner = await readOwner(thread.thread_dir, thread.thread);
  if (owner === undefined) return;
  const socket = existingHcSocket(host.env, host.home);
  const id = owner.terminal_id;
  const get = () =>
    socket === undefined
      ? command(host, "get", id)
      : hcTerminalGet(socket, id, AbortSignal.timeout(5000));
  const row = await get().catch(() => undefined);
  if (row === undefined || !matches(row, owner)) return;
  if (row["state"] === "live") {
    if (socket === undefined) await command(host, "kill", id);
    else await hcTerminalKill(socket, id, AbortSignal.timeout(5000));
  }
  const finished = await get().catch(() => undefined);
  if (finished === undefined || finished["state"] !== "finished" || !matches(finished, owner))
    return;
  if (socket === undefined) await command(host, "rm", id);
  else await hcTerminalRm(socket, id, AbortSignal.timeout(5000));
};
