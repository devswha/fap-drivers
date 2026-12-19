import { afterEach, beforeEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { isRecord } from "../src/core/disk/files.ts";
import { ok, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { FAKE_OMO, omoClient, standInOmo } from "./support/omo-stand-in.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

// A call that changed a thread, or may have, answers what it did: delivery unknown when the
// change may stand without a receipt, and an interrupt says whether it stopped the turn it meant.

const PROD = "00000000000040008000000000000002";
const UNKNOWN = {
  kind: "error",
  error: { code: "device_unavailable", details: { reason: "delivery_unknown" } },
};

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "hc");
});

afterEach(async () => {
  rig.release();
  await quietAll(reach.there);
  rig.dispose();
});

test("a device send stored there before its runner could start says delivery is unknown", async () => {
  const blocked = join(rig.base, "no-terminal");
  const client = reach.client({ FAKE_HC_BG_FAIL: blocked });
  const made = ok(await client.device("far-box").thread_create({ harness: "echo", name: "q" }));
  writeFileSync(blocked, "");

  const sent = await client
    .device("far-box")
    .thread_send({ thread: made.thread.thread, message: "m" });

  expect(sent).toMatchObject(UNKNOWN);
  expect(ok(await reach.there.thread_list({})).threads).toMatchObject([{ turns: 1, queued: 1 }]);
});

const lossySend = (broken: string): string => {
  const hc = join(rig.base, "reach-bin", "hc");
  return reach.program(
    "hc",
    `out=$("${hc}" "$@"); code=$?\ncase "$*" in *thread_send*) ${broken};; esac\nprintf '%s' "$out"; exit $code`,
  );
};

test("a device send with no pointer here whose answer is lost says delivery is unknown", async () => {
  const thread = ok(await reach.there.thread_create({ harness: "echo" })).thread.thread;

  const sent = await reach
    .client({ PATH: lossySend("exit 255") })
    .device("far-box")
    .thread_send({ thread, message: "single" });
  const far = ok(await reach.there.thread_read({ thread, wait_ms: WAIT_MS }));

  expect(far.turn?.response).toBe("echo: single");
  expect(sent).toMatchObject(UNKNOWN);
});

test("a device send answered with no receipt says delivery is unknown", async () => {
  const client = reach.client();
  const thread = ok(await client.device("far-box").thread_create({ harness: "echo" })).thread
    .thread;
  const PATH = lossySend(`printf '%s' '{"kind":"ok"}'; exit 0`);

  const sent = await reach
    .client({ PATH })
    .device("far-box")
    .thread_send({ thread, message: "single" });
  const far = ok(await reach.there.thread_read({ thread, wait_ms: WAIT_MS }));

  expect(far.turn?.response).toBe("echo: single");
  expect(sent).toMatchObject(UNKNOWN);
});

test("a close omo answered foreign_live_owner, its own hold released, says delivery is unknown", async () => {
  const asked: Record<string, unknown>[] = [];
  const tools = {
    ...toolsWith(asked),
    thread_close: async () => ({
      details: {
        result: {
          kind: "error",
          error: {
            code: "foreign_live_owner",
            message: "Another client still holds it, so only this tool's hold was released.",
            next_action: "Close it from the client that holds it.",
          },
        },
      },
    }),
  };
  const client = connect({ env: testEnv(rig), home: rig.base, tools });
  ok(await client.device("far-box").thread_create({ harness: "omo", name: "held" }));

  const closed = await client.thread_close({ thread: "held" });

  expect(closed).toMatchObject(UNKNOWN);
});

test("a relay close whose answer is lost after it ran says delivery is unknown", async () => {
  const client = omoClient(rig, standInOmo(rig, "remote close", true, { code: 255 }));
  const t = ok(await client.device(PROD).thread_create({ harness: "omo", prompt: "a" })).thread
    .thread;
  ok(await client.thread_read({ thread: t, wait_ms: WAIT_MS }));
  await quietAll(client);

  const closed = await client.thread_close({ thread: t });

  expect(closed).toMatchObject(UNKNOWN);
});

const sessionOf = (): string => {
  const file = readdirSync(rig.base).find((name) => /^fake-relay-.+\.json$/.test(name));
  if (file === undefined) throw new Error("the fake relay holds no session");
  return join(rig.base, file);
};

const outsideTurn = async (): Promise<() => { readonly interrupted: boolean }> => {
  const file = sessionOf();
  const id = file.slice(file.lastIndexOf("fake-relay-") + 11, -5);
  rig.hold();
  // omo takes a session only as it lives on its device.
  const target = `${PROD}/${id}`;
  const sent = Bun.spawn([FAKE_OMO, "remote", "send", target, "outside", "--no-wait", "--json"], {
    env: process.env,
    stdout: "ignore",
  });
  expect(await sent.exited).toBe(0);
  return () => {
    const json: unknown = JSON.parse(readFileSync(file, "utf8"));
    return { interrupted: isRecord(json) && json["interrupted"] === true };
  };
};

const finishedRelay = async () => {
  const client = omoClient(rig, FAKE_OMO);
  const t = ok(await client.device(PROD).thread_create({ harness: "omo", prompt: "a" })).thread
    .thread;
  ok(await client.thread_read({ thread: t, wait_ms: WAIT_MS }));
  await quietAll(client);
  return { client, t };
};

test("an interrupt naming a turn that does not run stops nothing", async () => {
  const { client, t } = await finishedRelay();
  const session = await outsideTurn();

  // t0001 has ended: a turn the thread has but does not run. A turn it never had is not_found.
  const stopped = ok(await client.thread_interrupt({ thread: t, turn_id: "t0001" }));

  expect(stopped).toMatchObject({ interrupted: false });
  expect(session().interrupted).toBe(false);
});

test("an interrupt that stopped the relay session's own turn says it did", async () => {
  const { client, t } = await finishedRelay();
  const session = await outsideTurn();

  const stopped = ok(await client.thread_interrupt({ thread: t }));

  expect(session().interrupted).toBe(true);
  expect(stopped).toMatchObject({ interrupted: true });
});
