import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { Refusal } from "../src/core/primitives/result.ts";
import { outcomeOf } from "../src/device/omo-outcome.ts";
import { quote, type Transport } from "../src/device/reach.ts";
import { linkTo } from "../src/link/link.ts";
import { closeLinks } from "../src/link/select.ts";
import { quietAll } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// How far a call on the per-call route got when its reach died after a fresh hello (IS-10), as
// the pipe route's classes say it (link/outcome.ts): a reach whose own words prove it never
// started the command did not deliver the write it carried, and one that may have started it
// leaves the write unknown.

const SEND = { thread: "0f4c9a52-8d3b-4e7a-9c1d-2b6e8f0a1c3d", message: "once" };

let rig: Rig;
let reach: Reach | undefined;
beforeEach(() => {
  rig = makeRig();
});
afterEach(async () => {
  await closeLinks();
  rig.release();
  if (reach !== undefined) await quietAll(reach.there);
  reach = undefined;
  rig.dispose();
});

// A send over `transport` whose reach answers the hello from the far home, as a reach that is up
// does, and then ends the send's own command with `said` on stderr and exit `code`.
const sendDying = async (transport: Transport, said: string, code: number) => {
  reach = makeReach(rig, transport);
  const PATH = reach.scripted(transport, `echo ${quote(said)} >&2\nexit ${code}`);
  const answered = await linkTo(reach.client({ PATH }).settings, "peer").call("thread_send", SEND, {
    byId: true,
  });
  if (answered.kind !== "error") throw new Error(`expected a refusal: ${JSON.stringify(answered)}`);
  const refusal = new Refusal(answered.error.code, answered.error.message, answered.error);
  return { link: answered.error.details?.["link"], outcome: outcomeOf("send", refusal) };
};

const NOT_REACHED = {
  link: { phase: "not_reached", route: "exec" },
  outcome: "not_delivered",
} as const;

test("over ssh, a session that never opened is not_reached: the send was not delivered", async () => {
  const refused = "ssh: connect to host peer port 22: Connection refused";

  expect(await sendDying("ssh", refused, 255)).toEqual(NOT_REACHED);
});

test("over ssh, a read whose session never opened is not_reached too, and asked once", async () => {
  reach = makeReach(rig, "ssh");
  const refused = "ssh: connect to host peer port 22: Connection refused";
  const asked = join(rig.base, "reads");
  const PATH = reach.scripted(
    "ssh",
    `echo read >>${quote(asked)}\necho ${quote(refused)} >&2\nexit 255`,
  );

  const answered = await linkTo(reach.client({ PATH }).settings, "peer").call(
    "thread_read",
    { thread: SEND.thread },
    { byId: true },
  );

  expect({
    link: answered.kind === "error" ? answered.error.details?.["link"] : answered.kind,
    asked: (await Bun.file(asked).text()).split("\n").filter(Boolean).length,
  }).toEqual({ link: NOT_REACHED.link, asked: 1 });
});

test("over ssh, a link cut after its session opened is unanswered: the send may have run", async () => {
  expect(await sendDying("ssh", "Connection to peer closed by remote host.", 255)).toEqual({
    link: { phase: "unanswered", route: "exec" },
    outcome: "unknown",
  });
});

test("a hello the reach brought no answer for leaves the send not_reached on the per-call route", async () => {
  reach = makeReach(rig, "ssh");
  const client = reach.client({ FAKE_REACH_FAIL: "255" });

  const answered = await linkTo(client.settings, "peer").call("thread_send", SEND, { byId: true });

  if (answered.kind !== "error") throw new Error(`expected a refusal: ${JSON.stringify(answered)}`);
  const refusal = new Refusal(answered.error.code, answered.error.message, answered.error);
  expect({
    reason: answered.error.details?.["reason"],
    link: answered.error.details?.["link"],
    outcome: outcomeOf("send", refusal),
  }).toEqual({ reason: "hello_failed", ...NOT_REACHED });
});

test("over herdr-core, a machine the core does not know never ran the send: not_reached", async () => {
  const unknown =
    '{"error":{"code":-32000,"data":{"kind":"machine_unknown"},"message":"machine_unknown"}}';

  expect(await sendDying("hc", unknown, 1)).toEqual(NOT_REACHED);
});
