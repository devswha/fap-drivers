import { isRecord, type Json } from "../../core/disk/files.ts";
import type { Item, ThreadView } from "./answers.ts";
import { answer, pendingQuestions, question, read, wait } from "./client.ts";
import type { Session } from "./mcp.ts";

// Following one run of a T3 thread to its end: wait on that run by its id, then read the
// thread's activity from the last settled position and pass on each item of the run once per
// status it reaches. A question the run asks goes to the runner, whose answer goes back to T3. A
// permission approval cannot be answered over MCP, so the run is left to a person and the turn
// ends saying where.

export const POLL_MS = 10_000;
const ENDED = new Set(["completed", "interrupted", "failed", "cancelled", "rolled_back", "idle"]);
const FINAL_ITEM = new Set(["completed", "failed", "cancelled", "interrupted", "declined"]);

export type Run = {
  readonly threadId: string;
  readonly runId: string;
  readonly floor: number;
  readonly structured: boolean;
  readonly link?: string;
};

export type FollowIo = {
  /** Writes one notification to the runner. */
  readonly emit: (frame: Json) => void;
  /** Sends the runner a request and resolves with its result. */
  readonly ask: (method: string, params: Json) => Promise<Json>;
};

/** An assistant message cut at T3's item limit, read on to its end. */
const wholeText = async (session: Session, threadId: string, item: Item): Promise<Item> => {
  let text = item.text ?? "";
  let offset = item.nextTextOffset ?? null;
  while (offset !== null && offset !== undefined) {
    const rest = (await read(session, { threadId, itemId: item.itemId, textOffset: offset }))
      .items[0];
    text += rest?.text ?? "";
    offset = rest?.nextTextOffset ?? null;
  }
  return { ...item, text, nextTextOffset: null };
};

type Cursor = { after: number; readonly seen: Map<string, string> };

/** Reads every new item of the run once per status; the cursor stays before an unsettled one. */
const drain = async (
  session: Session,
  run: Run,
  cursor: Cursor,
  io: FollowIo,
): Promise<ThreadView> => {
  let at = cursor.after;
  let open: number | undefined;
  for (;;) {
    const page = await read(session, { threadId: run.threadId, after: at });
    for (const item of page.items) {
      if (item.position <= at) continue;
      at = item.position;
      if (item.runId !== run.runId) continue;
      if (!FINAL_ITEM.has(item.status)) open = Math.min(open ?? item.position, item.position);
      if (cursor.seen.get(item.itemId) === item.status) continue;
      cursor.seen.set(item.itemId, item.status);
      const whole =
        item.type === "assistant_message" &&
        item.nextTextOffset !== null &&
        item.nextTextOffset !== undefined
          ? await wholeText(session, run.threadId, item)
          : item;
      io.emit({ method: "t3/item", params: { runId: run.runId, item: whole } });
    }
    if (!page.hasMore || page.items.length === 0) {
      cursor.after = open === undefined ? at : open - 1;
      return page.thread;
    }
  }
};

/** Answers the run's new questions through the runner; true when an approval is left waiting. */
const questions = async (
  session: Session,
  run: Run,
  view: ThreadView,
  asked: Set<string>,
  io: FollowIo,
): Promise<boolean> => {
  const ids = await pendingQuestions(session, run.threadId);
  for (const requestId of ids.filter((id) => !asked.has(id))) {
    asked.add(requestId);
    const asking = await question(session, run.threadId, requestId);
    const reply = await io.ask("t3/question", { runId: run.runId, requestId, questions: asking });
    const answers = isRecord(reply["answers"]) ? reply["answers"] : {};
    await answer(session, { threadId: run.threadId, requestId, answers });
  }
  return (view.pendingRequestCount ?? 0) > ids.length;
};

/** Follows `run` until it ends or waits on an approval, telling the runner what happens. */
export const followRun = async (session: Session, run: Run, io: FollowIo): Promise<void> => {
  const cursor: Cursor = { after: run.floor, seen: new Map() };
  const asked = new Set<string>();
  for (;;) {
    const waited = await wait(session, {
      threadId: run.threadId,
      runId: run.runId,
      timeoutMs: POLL_MS,
      ...(run.structured ? { untilOutput: true } : {}),
    });
    const view = await drain(session, run, cursor, io);
    const link = view.link ?? run.link;
    const where = link === undefined || link === null ? {} : { link };
    if (ENDED.has(waited.status)) {
      const output = waited.output === undefined ? {} : { output: waited.output };
      io.emit({
        method: "t3/settled",
        params: { runId: run.runId, status: waited.status, ...output, ...where },
      });
      return;
    }
    const asking = waited.status === "waiting" || (view.pendingRequestCount ?? 0) > 0;
    if (asking && (await questions(session, run, view, asked, io))) {
      io.emit({ method: "t3/approval", params: { runId: run.runId, ...where } });
      return;
    }
  }
};
