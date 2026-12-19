import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { basename } from "node:path";
import { readTurns as importedTurns } from "../src/core/create/import-agy-source.ts";
import { now, writeJson } from "../src/core/disk/files.ts";
import { openEventLog } from "../src/core/events/events.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { reserveSlot, turnFiles } from "../src/core/thread-store/slots.ts";
import { readRecord } from "../src/core/thread-store/store.ts";
import { finishTurn } from "../src/core/thread-store/turns.ts";
import { firstMessage, SESSION_LOST } from "../src/core/turn-runner/first-message.ts";
import { nextQueued } from "../src/core/turn-runner/turn-admission.ts";
import { clientFor } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const earlier = TurnId("t9999");
const later = TurnId("t10000");
let rig: Rig;
let dir: string;
beforeEach(async () => {
  rig = makeRig();
  dir = await rig.thread({ mode: "rpc" });
  for (const turn_id of [earlier, later]) {
    const files = turnFiles(dir, turn_id);
    await mkdir(files.dir, { recursive: true });
    await writeJson(files.request, { turn_id, message: turn_id, created_at: now(), model: "test" });
  }
});
afterEach(() => rig.dispose());

test("the runner takes t9999 before t10000", async () => {
  expect((await nextQueued(dir, "test"))?.turn_id).toBe(earlier);
});

test("import preserves the numeric order of the source turns", async () => {
  expect((await importedTurns(dir)).map((turn) => turn.id)).toEqual([earlier, later]);
});

test("session loss on t9999 restores the skills header on t10000", async () => {
  const record = await readRecord(dir);
  if (!record) throw new Error("missing fixture record");
  await finishTurn(dir, {
    turn_id: earlier,
    status: "error",
    error_kind: SESSION_LOST,
    response: "",
    ended_at: now(),
  });
  expect(await firstMessage(dir, record, later)).toEqual({ resend: true, session_replaced: true });
});

for (const from_turn of [earlier, later]) {
  test(`events starting at ${from_turn} replay only that turn and its successors`, async () => {
    const log = openEventLog(dir);
    for (const turn_id of [earlier, later]) {
      await finishTurn(dir, { turn_id, status: "success", response: "ok", ended_at: now() });
      log.end(turn_id, { kind: "turn_ended", status: "success", response: "ok" });
    }
    const events = clientFor(rig).events({ thread: basename(dir), from_turn, until_idle: true });
    const ended: string[] = [];
    for await (const event of events) if (event.kind === "turn_ended") ended.push(event.turn_id);
    expect(ended).toEqual(from_turn === earlier ? [earlier, later] : [later]);
  });
}

test("new reservations follow the highest imported id even when slots are sparse", async () => {
  expect(await reserveSlot(dir)).toBe(TurnId("t10001"));
});
