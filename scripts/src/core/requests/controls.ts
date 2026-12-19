import { existsSync, mkdirSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  asText,
  createExclusive,
  isRecord,
  now,
  readJson,
  writeJson,
  type Json,
} from "../disk/files.ts";
import type { TurnId } from "../primitives/ids.ts";
import { closeListenerOnce, hangBell, ringBell } from "../thread-store/inbox-bell.ts";
import { ERROR_CODES, type ErrorCode } from "../primitives/result.ts";
import { turnFiles } from "../thread-store/slots.ts";
import { systemWatching, watchPaths } from "../disk/tail.ts";

// A control is a caller's word to the running turn that is no message: an answer to a request
// the harness raised (requests.ts), or the cancel of one tool call or terminal. It sits beside the
// steer inbox, one folder per turn: the caller writes it under turns/<turn>/controls and rings the
// turn's controls bell, the runner settles it once, and the caller waits a bounded time for that
// settlement. A settlement is a file made by exclusive create, so whoever settles first (the
// runner, or a caller that gave up waiting) is the one answer every reader sees.

export type AnswerControl = {
  readonly kind: "answer";
  readonly request_id: string;
  readonly option_id?: string;
  readonly answer?: unknown;
  readonly comment?: string;
  readonly digest?: string;
  /** Who answered, as the `by` of the `request_resolved` event says it. */
  readonly by: Json;
};

export type CancelControl = {
  readonly kind: "cancel_entity";
  readonly entity: "tool_call" | "terminal" | "subagent";
  readonly entity_id: string;
};

export type ControlBody = AnswerControl | CancelControl;

export type Settlement =
  | { readonly ok: true; readonly result?: Json }
  | {
      readonly ok: false;
      readonly code: ErrorCode;
      readonly message: string;
      /** The refusal's details.reason, for a caller that tells refusals of one code apart. */
      readonly reason?: string;
    };

/** A control as the runner reads it; `settle` answers whether this settlement was the first. */
export type Control = ControlBody & {
  readonly id: string;
  readonly settle: (settlement: Settlement) => Promise<boolean>;
};

/** How long a caller waits for the runner to settle its control. */
export const CONTROL_WAIT_MS = 20_000;

export const controlsDir = (threadDir: string, turn: TurnId): string =>
  join(turnFiles(threadDir, turn).dir, "controls");

const fileOf = (dir: string, id: string): string => join(dir, `${id}.json`);
const settledOf = (dir: string, id: string): string => join(dir, `${id}.settled.json`);

const settleFile = (dir: string, id: string, settlement: Settlement): Promise<boolean> =>
  createExclusive(settledOf(dir, id), settlement);

const readSettlement = async (dir: string, id: string): Promise<Settlement | undefined> => {
  const json = await readJson(settledOf(dir, id));
  if (json === undefined) return undefined;
  if (json["ok"] === true)
    return isRecord(json["result"]) ? { ok: true, result: json["result"] } : { ok: true };
  const code = ERROR_CODES.find((known) => known === json["code"]) ?? "invalid_arguments";
  const reason = asText(json["reason"]);
  return {
    ok: false,
    code,
    message: asText(json["message"]) ?? "The control was refused.",
    ...(reason === undefined ? {} : { reason }),
  };
};

const unavailable = (message: string): Settlement => ({
  ok: false,
  code: "approval_unavailable",
  message,
});

/** Posts a control to a running turn and answers its settlement, or the caller's own after the wait. */
export const postControl = async (
  threadDir: string,
  turn: TurnId,
  body: ControlBody,
  options: { readonly wait_ms?: number } = {},
): Promise<Settlement> => {
  const dir = controlsDir(threadDir, turn);
  await mkdir(dir, { recursive: true });
  const id = Bun.randomUUIDv7();
  const deadline = Date.now() + (options.wait_ms ?? CONTROL_WAIT_MS);
  // Watched before the control is written, so a settlement written at once is never missed.
  const changes = watchPaths([dir]);
  try {
    await writeJson(fileOf(dir, id), { id, created_at: now(), ...body });
    await ringBell(threadDir, "controls");
    for (;;) {
      const settled = await readSettlement(dir, id);
      if (settled !== undefined) return settled;
      const left = deadline - Date.now();
      if (left <= 0) break;
      const budget = new AbortController();
      await Promise.race([changes.next(), systemWatching.after(left, budget.signal)]);
      budget.abort();
    }
  } finally {
    changes.close();
  }
  const gaveUp = unavailable("No runner took the answer in time: the turn is not answering.");
  if (await settleFile(dir, id, gaveUp)) return gaveUp;
  return (await readSettlement(dir, id)) ?? gaveUp;
};

const ENTITIES = ["tool_call", "terminal", "subagent"] as const;

// The runner reads what a caller's process wrote: anything but a control is settled refused.
const bodyOf = (json: Json): ControlBody | undefined => {
  const request_id = asText(json["request_id"]);
  if (json["kind"] === "answer" && request_id !== undefined) {
    const option_id = asText(json["option_id"]);
    const comment = asText(json["comment"]);
    const digest = asText(json["digest"]);
    return {
      kind: "answer",
      request_id,
      ...(option_id === undefined ? {} : { option_id }),
      ...(json["answer"] === undefined ? {} : { answer: json["answer"] }),
      ...(comment === undefined ? {} : { comment }),
      ...(digest === undefined ? {} : { digest }),
      by: isRecord(json["by"]) ? json["by"] : { actor: "user" },
    };
  }
  const entity = ENTITIES.find((known) => known === json["entity"]);
  const entity_id = asText(json["entity_id"]);
  if (json["kind"] === "cancel_entity" && entity !== undefined && entity_id !== undefined)
    return { kind: "cancel_entity", entity, entity_id };
  return undefined;
};

const idOf = (name: string): string | undefined =>
  name.endsWith(".json") && !name.endsWith(".settled.json") ? name.slice(0, -5) : undefined;

export type Controls = {
  readonly items: AsyncIterable<Control>;
  /** Stops reading; every control left unsettled is settled approval_unavailable. */
  readonly close: () => Promise<void>;
};

export type ControlsOptions = {
  readonly threadDir: string;
  readonly turn: TurnId;
  /** How long the watch waits before it looks again unprompted (tail.ts). */
  readonly rescan_ms?: number;
};

/** For the runner of `turn`: offers each control posted to it once, until closed. */
export const openControls = (options: ControlsOptions): Controls => {
  const { threadDir, turn } = options;
  const dir = controlsDir(threadDir, turn);
  mkdirSync(dir, { recursive: true });
  const changes = watchPaths([dir], options.rescan_ms);
  let unhang: () => Promise<void>;
  try {
    unhang = hangBell(threadDir, changes.poke, "controls");
  } catch (error) {
    changes.close();
    throw error;
  }
  const seen = new Set<string>();
  const queue: Control[] = [];
  let closed = false;
  let wake: (() => void) | undefined;
  const take = async (id: string): Promise<void> => {
    seen.add(id);
    if (existsSync(settledOf(dir, id))) return;
    const json = await readJson(fileOf(dir, id));
    const body = json === undefined ? undefined : bodyOf(json);
    const settle = (settlement: Settlement) => settleFile(dir, id, settlement);
    if (body === undefined) {
      await settle({ ok: false, code: "invalid_arguments", message: "This is not a control." });
      return;
    }
    queue.push({ ...body, id, settle });
    wake?.();
  };
  const scan = async (): Promise<void> => {
    for (;;) {
      if (closed) return;
      for (const name of await readdir(dir)) {
        const id = idOf(name);
        if (id !== undefined && !seen.has(id) && !closed) await take(id);
      }
      await changes.next();
    }
  };
  // A scan that fails stops offering; its failure is the close's, so it is never unhandled.
  const failures: unknown[] = [];
  const record = (error: unknown): void => {
    failures.push(error);
  };
  const scanning = scan().catch(record);
  async function* items(): AsyncGenerator<Control> {
    for (;;) {
      if (closed) return;
      const next = queue.shift();
      if (next !== undefined) yield next;
      else
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
    }
  }
  return {
    items: items(),
    close: closeListenerOnce(async () => {
      closed = true;
      changes.close();
      wake?.();
      // Removing a bell may throw synchronously. Still join the scanner and
      // refuse each outstanding answer before reporting teardown failures.
      try {
        await unhang();
      } catch (error) {
        record(error);
      }
      await scanning;
      queue.length = 0;
      const left = unavailable("The turn ended before it took the answer.");
      for (const name of (await readdir(dir).catch(record)) ?? []) {
        const id = idOf(name);
        if (id !== undefined) await settleFile(dir, id, left).catch(record);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, "Control teardown failed");
    }),
  };
};
