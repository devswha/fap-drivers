import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HarnessEvent } from "../../driver-kit/contract.ts";
import { openEventLog, type EventLog } from "../events/events.ts";
import { asText, now } from "../disk/files.ts";
import { ThreadId, TurnId } from "../primitives/ids.ts";
import { lockPath } from "../process/lock.ts";
import { narrate, type Narrator } from "../events/narrate.ts";
import { extendOrigin, nodeId } from "../thread-store/origin.ts";
import { storedJson } from "../redaction/publication.ts";
import { turnFiles } from "../thread-store/slots.ts";
import type { ThreadRecord } from "../thread-store/store.ts";
import type { SubagentBody, SubagentState } from "../events/subagent.ts";
import type { FinalStatus } from "../thread-store/turns.ts";
import { childState, ENDS } from "./state.ts";
import type { VocabularyBody } from "../events/vocabulary.ts";

// The children one runner's harness started (fap#11). A child is announced by a `subagent` row
// and becomes a thread of its own: a record linked to its parent, a lock held by the parent's
// runner, and a turn for each stretch of work, from `running` to its next `idle` or end. Its
// events go to its own log, never the parent's; the parent's stream keeps one row per child, which
// a request of the child's moves to `requires_action`.

type Open = { readonly turn: TurnId; readonly narrator: Narrator; said: string };
type Child = {
  readonly record: ThreadRecord;
  readonly owner: Child | undefined;
  readonly dir: string;
  readonly log: EventLog;
  readonly parent_turn_id: TurnId;
  turns: number;
  open: Open | undefined;
  cancellable: boolean;
  state: SubagentState | undefined;
  orphaned: boolean;
};

const writeSync = (path: string, value: unknown, format?: "result"): void => {
  const draft = `${path}.${process.pid}.tmp`;
  writeFileSync(draft, storedJson(path, value, format));
  renameSync(draft, path);
};

const said = (event: VocabularyBody): string => {
  if ((event.kind !== "message_chunk" && event.kind !== "message") || event.role !== "assistant")
    return "";
  const blocks = event.kind === "message" ? (event.content ?? []) : [event.content];
  return blocks
    .map((block) => asText(Object.entries(block).find(([name]) => name === "text")?.[1]) ?? "")
    .join("");
};

export type Subagents = {
  /** The parent's row for `event`, the child made first when the row announces it. */
  readonly row: (event: SubagentBody, parent_turn_id: TurnId) => SubagentBody | undefined;
  /** Writes a child's event to its own thread; answers the parent's row when the event changes it. */
  readonly tell: (native: string, event: VocabularyBody) => SubagentBody | undefined;
  /** Ends cancellable open children as canceled and marks non-cancellable ones orphaned on parent interrupt. */
  readonly onParentInterrupt: (emit: (event: HarnessEvent) => void) => void;
  readonly knows: (native: string) => boolean;
};

export const openSubagents = (
  parent: ThreadRecord,
  parentDir: string,
  machine: string,
): Subagents => {
  const children = new Map<string, Child>();
  const stateDir = dirname(dirname(parentDir));

  const make = (
    native: string,
    row: SubagentBody,
    parent_turn_id: TurnId,
    owner: Child | undefined,
  ): Child => {
    const source = owner?.record ?? parent;
    const parentNode = nodeId(machine, source.thread);
    const thread = ThreadId(Bun.randomUUIDv7());
    const dir = join(stateDir, "threads", thread);
    mkdirSync(join(dir, "turns"), { recursive: true });
    const at = now();
    const { idempotency_key: _k, idempotency_fingerprint: _f, alias: _a, ...inherited } = source;
    const record: ThreadRecord = {
      ...inherited,
      thread,
      name: `${source.name}/${row.title ?? native}`,
      subagent: {
        parent_thread: source.thread,
        parent_turn_id,
        native_id: native,
        ...(row.tool_call_id === undefined ? {} : { tool_call_id: row.tool_call_id }),
      },
      origin: extendOrigin(
        { kind: "harness_thread", id: parentNode, machine },
        source.origin,
        "local",
        at,
      ),
      created_at: at,
      updated_at: at,
    };
    writeSync(join(dir, "thread.json"), record);
    // The parent's runner holds the child: it is live exactly while that runner is.
    writeSync(lockPath(dir, 1), { at, pid: process.pid });
    return {
      record,
      owner,
      dir,
      log: openEventLog(dir),
      parent_turn_id,
      turns: 0,
      open: undefined,
      cancellable: row.capabilities?.cancel !== undefined,
      state: row.state,
      orphaned: false,
    };
  };

  const begin = (child: Child, row: SubagentBody): Open => {
    child.turns += 1;
    const turn = TurnId(`t${String(child.turns).padStart(4, "0")}`);
    const files = turnFiles(child.dir, turn);
    mkdirSync(files.dir, { recursive: true });
    const message = row.description ?? row.title ?? "";
    writeSync(files.request, { turn_id: turn, message, model: parent.model, created_at: now() });
    writeSync(files.claim, { pid: process.pid, at: now(), intent: "run" });
    child.log.append(turn, { kind: "turn_started", model: parent.model });
    child.open = { turn, narrator: narrate(child.log, turn), said: "" };
    return child.open;
  };

  const end = (child: Child, status: FinalStatus): void => {
    const open = child.open;
    if (open === undefined) return;
    child.open = undefined;
    open.narrator.flush();
    const files = turnFiles(child.dir, open.turn);
    const result = { turn_id: open.turn, status, response: open.said, ended_at: now() };
    writeSync(files.result, result, "result");
    child.log.append(open.turn, { kind: "turn_ended", status, response: open.said });
  };

  const linked = (
    row: SubagentBody,
    native: string,
    child: Child,
    clearedOrphan: boolean,
  ): SubagentBody => ({
    ...row,
    thread: child.record.thread,
    native_id: native,
    parent_turn_id: child.parent_turn_id,
    ...(clearedOrphan && row.orphaned === undefined ? { orphaned: false } : {}),
  });

  const announce = (event: SubagentBody, source: TurnId | Child) => {
    const native = event.native_id ?? event.thread;
    const known = children.get(native);
    const owner = typeof source === "string" ? undefined : source;
    if (known !== undefined && known.owner !== owner) return undefined;
    const parent_turn_id =
      typeof source === "string"
        ? source
        : (known?.parent_turn_id ??
          (source.open ?? begin(source, { kind: "subagent", thread: source.record.thread })).turn);
    const child = known ?? make(native, event, parent_turn_id, owner);
    children.set(native, child);
    if (event.capabilities !== undefined)
      child.cancellable = event.capabilities.cancel !== undefined;
    if (event.state !== undefined) child.state = event.state;
    const clearedOrphan = child.orphaned;
    child.orphaned = false;
    const ending = event.state === undefined ? undefined : ENDS[event.state];
    if (ending !== undefined) end(child, ending);
    else if (child.open === undefined && (known === undefined || event.state !== undefined))
      begin(child, event);
    return linked(event, native, child, clearedOrphan);
  };

  // A descendant's state belongs to its immediate parent, never the runner's stream.
  const publish = (child: Child, row: SubagentBody): SubagentBody | undefined => {
    if (child.owner === undefined) return row;
    child.owner.open?.narrator.emit({ type: "vocabulary", event: row });
    return undefined;
  };

  return {
    knows: (native) => children.has(native),
    row: announce,
    tell: (native, event) => {
      const child = children.get(native);
      if (child === undefined) return undefined;
      if (event.kind === "subagent") {
        const row = announce(event, child);
        if (row !== undefined) child.open?.narrator.emit({ type: "vocabulary", event: row });
        return undefined;
      }
      const state = childState(event);
      const ending = state === undefined ? undefined : ENDS[state];
      if (child.open === undefined && ending !== undefined) return undefined;
      const open = child.open ?? begin(child, { kind: "subagent", thread: native });
      open.said += said(event);
      open.narrator.emit({ type: "vocabulary", event });
      if (state === undefined) return undefined;
      if (ending !== undefined) end(child, ending);
      const clearedOrphan = child.orphaned;
      child.orphaned = false;
      child.state = state;
      const row: SubagentBody = {
        kind: "subagent",
        thread: child.record.thread,
        state,
        ...(event.kind === "request" ? { request_id: event.request_id } : {}),
      };
      return publish(child, linked(row, native, child, clearedOrphan));
    },
    onParentInterrupt: (emit) => {
      // Registration is parent-first. Settle descendants before closing their parent's log.
      for (const [native, child] of [...children].reverse()) {
        if (child.open === undefined || child.orphaned) continue;
        if (child.cancellable) {
          end(child, "canceled");
          child.state = "cancelled";
        } else child.orphaned = true;
        const row = publish(child, {
          kind: "subagent",
          thread: child.record.thread,
          native_id: native,
          parent_turn_id: child.parent_turn_id,
          state: child.state ?? "running",
          ...(child.orphaned ? { orphaned: true } : {}),
        });
        if (row !== undefined) emit({ type: "vocabulary", event: row });
      }
    },
  };
};

/**
 * The turn's emit with the children routed out: an event a child said goes to the child's own
 * thread, and a `subagent` row is linked to the child before it reaches the parent's stream.
 */
export const routed =
  (subagents: Subagents, emit: (event: HarnessEvent) => void, turn: TurnId) =>
  (event: HarnessEvent): void => {
    if (event.type !== "vocabulary") {
      emit(event);
      return;
    }
    const { subagent: native, ...rest } = event;
    if (native !== undefined && subagents.knows(native)) {
      const row = subagents.tell(native, event.event);
      if (row !== undefined) emit({ type: "vocabulary", event: row });
      return;
    }
    if (event.event.kind === "subagent") {
      const row = subagents.row(event.event, turn);
      if (row !== undefined) emit({ ...rest, event: row });
    } else emit(rest);
  };
