import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { waitForFile } from "../src/core/disk/files.ts";
import { ok, quietAll, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { omoClient as connectOmo, sessionText, standInOmo } from "./support/omo-stand-in.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A call that changes a thread reaches it at most once, and when its answer is lost the receipt
// says delivery is unknown. Each stand-in runs the real step, then loses its answer.

const PROD = "00000000000040008000000000000002";

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "hc");
});

afterEach(async () => {
  rig.release();
  await quietAll(reach.there);
  await quietAll(reach.client());
  rig.dispose();
});

const lossyOmo = (match: string, ran: boolean): string =>
  standInOmo(rig, match, ran, { code: 255 });

const omoClient = (omo: string) => connectOmo(rig, omo);

test("M1: a steer whose answer is lost is never sent again as a turn of its own", async () => {
  rig.hold();
  const client = omoClient(lossyOmo("--steer", true));
  const made = ok(await client.device(PROD).thread_create({ harness: "omo", prompt: "hold" }));
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  ok(
    await client.thread_send({
      thread: made.thread.thread,
      message: "single steering call",
      delivery: "steer",
    }),
  );
  rig.release();
  ok(await client.thread_read({ thread: made.thread.thread, wait_ms: WAIT_MS }));

  expect(sessionText().split("single steering call").length - 1).toBe(1);
});

test("M2: an interrupt omo did not confirm does not end the turn as interrupted", async () => {
  rig.hold();
  const client = omoClient(lossyOmo("remote interrupt", false));
  const made = ok(await client.device(PROD).thread_create({ harness: "omo", prompt: "hold" }));
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const stopped = await client.thread_interrupt({ thread: made.thread.thread });

  expect(stopped).toMatchObject({
    kind: "error",
    error: { details: { reason: "delivery_unknown" } },
  });
  expect(JSON.parse(sessionText())).toMatchObject({ interrupted: false });
});

test("M2: a send on a known device thread whose answer is lost says delivery is unknown", async () => {
  const client = reach.client();
  const made = ok(await client.device("far-box").thread_create({ harness: "echo", prompt: "a" }));
  ok(await client.thread_read({ thread: `far-box/${made.thread.thread}`, wait_ms: WAIT_MS }));
  const hc = join(rig.base, "reach-bin", "hc");
  const PATH = reach.program(
    "hc",
    `out=$("${hc}" "$@"); code=$?\ncase "$*" in *thread_send*) exit 255;; esac\nprintf '%s' "$out"; exit $code`,
  );

  const sent = await reach
    .client({ PATH })
    .thread_send({ thread: made.thread.thread, message: "lost" });
  const far = ok(
    await client.thread_read({ thread: `far-box/${made.thread.thread}`, wait_ms: WAIT_MS }),
  );

  expect(sent).toMatchObject({ kind: "error", error: { details: { reason: "delivery_unknown" } } });
  expect(far.thread).toMatchObject({ turns: 2 });
});

const unconfirmedOmo = (): string =>
  standInOmo(rig, "--steer", true, {
    stdout: '{"kind":"error","error":{"code":"delivered_unconfirmed","message":"no ack"}}',
    code: 1,
  });

test("N1: a steer omo took but could not confirm is never sent again", async () => {
  rig.hold();
  const client = omoClient(unconfirmedOmo());
  const made = ok(await client.device(PROD).thread_create({ harness: "omo", prompt: "hold" }));
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  ok(
    await client.thread_send({
      thread: made.thread.thread,
      message: "one steer",
      delivery: "steer",
    }),
  );
  rig.release();
  ok(await client.thread_read({ thread: made.thread.thread, wait_ms: WAIT_MS }));

  expect(sessionText().split("one steer").length - 1).toBe(1);
});
