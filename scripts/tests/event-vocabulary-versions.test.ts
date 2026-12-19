import { afterEach, beforeEach, expect, test } from "bun:test";
import { symlinkSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { closeLinks } from "../src/link/select.ts";
import { ok, quietAll } from "./support/client.ts";
import { BUN, CLI } from "./support/cli-run.ts";
import { testEnv } from "./support/client.ts";
import { farSkill, skillAt } from "./support/old-skill.ts";
import { CHOOSING, makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A vocabulary is asked only of a host that serves it: a skill from before event vocabulary 2
// would ignore the flag and answer today's stream, so the caller refuses before it subscribes.
// And a command line that names a vocabulary this skill does not serve is refused, not ignored.

const BEFORE_VOCABULARY = "29f84f6de7cc";

let rig: Rig;
let reach: Reach;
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
    rig.dispose();
  }
});

test(`a subscriber asking a host on ${BEFORE_VOCABULARY} for vocabulary 2 is refused, and vocabulary 1 still streams`, async () => {
  const tree = await skillAt(BEFORE_VOCABULARY, join(rig.base, `skill-${BEFORE_VOCABULARY}`));
  unlinkSync(farSkill(reach));
  symlinkSync(tree, farSkill(reach));
  const client = reach.client(CHOOSING);
  try {
    const made = ok(
      await client.device("far-box").thread_create({ harness: "echo", name: "older", prompt: "a" }),
    );
    const thread = made.thread.thread;
    const asked = (vocabulary: 1 | 2) =>
      Array.fromAsync(
        client.events({ thread, all_scope: true, replay: true, until_idle: true, vocabulary }),
      );
    const refused: unknown = await asked(2).catch((error: unknown) => error);
    const streamed = await asked(1);
    expect({
      refused,
      ended: streamed.some((event) => event.kind === "turn_ended"),
    }).toMatchObject({
      refused: { body: { code: "unsupported", details: { reason: "vocabulary_unsupported" } } },
      ended: true,
    });
  } finally {
    await client.close();
  }
});

for (const command of ["events", "watch"] as const)
  test(`cli.ts ${command} refuses a vocabulary this skill does not serve`, async () => {
    const dir = await rig.thread({ mode: "print" });
    const child = Bun.spawn([BUN, CLI, command, basename(dir), "--vocabulary", "3"], {
      env: testEnv(rig),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect({
      code: code === 0 ? "ok" : "refused",
      said: stderr.includes("vocabulary must be one of 1, 2."),
    }).toEqual({
      code: "refused",
      said: true,
    });
  });
