import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../src/core/disk/files.ts";
import { recordOf } from "../src/link/record.ts";
import { closeLinks } from "../src/link/select.ts";
import { ok, quietAll, refusal } from "./support/client.ts";
import { farSkill, skillAt } from "./support/old-skill.ts";
import { CHOOSING, makeReach, pipeOpens, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A fleet is never upgraded at one instant. Older skills, unpacked from this repository's history
// into the rig and linked as the far home's skill the way an install leaves it, against this one in
// both directions: this caller to an older host, and an older `cli.ts` as the caller of this host.
// d01c0c8881cd predates the link handshake and thread protocol 5; 29f84f6de7cc speaks protocol 5 and is the
// newest skill without `link serve`.

const BEFORE_PROTOCOL_5 = "d01c0c8881cd";
const BEFORE_LINK_SERVE = "29f84f6de7cc";
const BUN = Bun.which("bun") ?? process.execPath;

let rig: Rig;
let reach: Reach;
const trees = new Map<string, string>();
beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "ssh");
});
afterEach(async () => {
  try {
    await closeLinks();
    rig.release();
    await quietAll(reach.there);
  } finally {
    trees.clear();
    rig.dispose();
  }
});

const treeAt = async (revision: string): Promise<string> => {
  const made = trees.get(revision);
  if (made !== undefined) return made;
  const tree = await skillAt(revision, join(rig.base, `skill-${revision}`));
  trees.set(revision, tree);
  return tree;
};

const hostAt = async (revision: string): Promise<void> => {
  const tree = await treeAt(revision);
  unlinkSync(farSkill(reach));
  symlinkSync(tree, farSkill(reach));
};

// An older skill's own command line, run as a caller on this machine, its device this host.
const callerAt = async (revision: string, op: string, input: object) => {
  const legacy = join(reach.far, ".agents", "skills", "omo-harness");
  if (!existsSync(legacy)) symlinkSync(farSkill(reach), legacy);
  const cli = join(await treeAt(revision), "scripts", "cli.ts");
  const caller = Bun.spawn([BUN, cli, "call", op, "--device", "far-box"], {
    env: reach.env,
    stdin: new Blob([JSON.stringify(input)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, code] = await Promise.all([new Response(caller.stdout).text(), caller.exited]);
  const answer: unknown = JSON.parse(stdout);
  return { kind: isRecord(answer) ? answer["kind"] : answer, code };
};

test(`this caller to a host on ${BEFORE_PROTOCOL_5}: the pipe finds no link serve, the per-call route answers, and the record says old_skill`, async () => {
  await hostAt(BEFORE_PROTOCOL_5);
  const client = reach.client(CHOOSING);

  const listed = ok(await client.device("far-box").thread_list({ all_scope: true }));

  expect({
    threads: listed.threads,
    reason: (await recordOf(client.settings.stateDir, "far-box"))?.route?.reason,
    starts: reach.starts().map((line) => line.kind),
  }).toEqual({ threads: [], reason: "old_skill", starts: ["link", "call", "call"] });
});

test(`a thread call to a host on ${BEFORE_PROTOCOL_5} is refused by name, as it was before the pipe: it predates thread protocol 5`, async () => {
  await hostAt(BEFORE_PROTOCOL_5);

  const made = await reach
    .client(CHOOSING)
    .device("far-box")
    .thread_create({ harness: "echo", prompt: "hello" });

  expect(refusal(made)).toEqual({ code: "unsupported", reason: "device_skill_outdated" });
});

test(`this caller to a host on ${BEFORE_LINK_SERVE}: create, send and events succeed on the per-call route`, async () => {
  await hostAt(BEFORE_LINK_SERVE);
  const client = reach.client(CHOOSING);

  const made = ok(
    await client.device("far-box").thread_create({ harness: "echo", name: "older", prompt: "a" }),
  );
  ok(await client.thread_send({ thread: made.thread.thread, message: "b" }));
  const events = await Array.fromAsync(
    client.events({ thread: made.thread.thread, all_scope: true, replay: true, until_idle: true }),
  );

  expect({
    answers: events.flatMap((event) => (event.kind === "turn_ended" ? [event.response] : [])),
    reason: (await recordOf(client.settings.stateDir, "far-box"))?.route?.reason,
    opens: pipeOpens(reach),
  }).toEqual({ answers: ["echo: a", "echo: b"], reason: "old_skill", opens: 1 });
});

for (const revision of [BEFORE_PROTOCOL_5, BEFORE_LINK_SERVE])
  test(`${revision}'s cli.ts as the caller of this host: its call --device is answered`, async () => {
    const listed = await callerAt(revision, "thread_list", {});
    const made = await callerAt(revision, "thread_create", { harness: "echo", prompt: "hello" });

    expect({ listed, made }).toEqual({
      listed: { kind: "ok", code: 0 },
      made: { kind: "ok", code: 0 },
    });
  });
