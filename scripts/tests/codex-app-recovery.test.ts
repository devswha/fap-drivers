import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { ok, quiet, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const FAKE = join(import.meta.dir, "support", "fake-codex-app-server.ts");

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

test("a connection dropped mid-turn ends that turn with the server's text; the next resumes", async () => {
  const fault = join(rig.base, "drop-once");
  writeFileSync(fault, "");
  client = connect({
    env: { ...testEnv(rig), FAKE_CODEX_APP_DROP: fault },
    home: rig.base,
    bins: { codex: FAKE },
  });
  const { thread } = ok(
    await client.thread_create({ harness: "codex", prompt: "a", surface: "app-server-own" }),
  ).thread;
  await quiet(client, thread);
  const dropped = ok(await client.thread_read({ thread })).turn;
  ok(await client.thread_send({ thread, message: "b" }));
  await quiet(client, thread);
  const next = ok(await client.thread_read({ thread })).turn;
  const resumed = rig
    .fake()
    .filter((line) => line.kind === "stdin" && line.text.includes('"thread/resume"'));

  expect(dropped).toMatchObject({ status: "error" });
  expect(dropped?.error).toContain("the fake dropped the connection");
  expect(next).toMatchObject({ status: "success", response: "echo: b" });
  expect(resumed).toHaveLength(1);
}, 60_000);
