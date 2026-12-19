import { afterEach, beforeEach, expect, test } from "bun:test";
import { isRecord, waitForFile } from "../src/core/disk/files.ts";
import { renderNative } from "../src/handover/context.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { openTurn, turnFiles } from "../src/core/thread-store/turns.ts";
import { ok, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// The skills a create asks for reach the agent with the first message it really receives, once:
// sent again after a first turn that never reached it (code-yeongyu/fap-drivers#6), and again in the new session a turn
// opens after the agent lost the thread's (code-yeongyu/fap-drivers#9), which an adopted session never is.

const line = () =>
  `Activate these skills first and follow them: demo (${join(rig.base, "skills/demo/SKILL.md")}).`;
const configure = (text: string) => {
  const folder = join(rig.base, ".config", "fap-drivers");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "defaults.json"), text);
};
const FAKE_ACP = join(import.meta.dir, "support", "fake-acp.ts");

// A FAP agent that dies before it acks a prompt holding "die" and otherwise answers what it got.
const DYING = `for await (const line of console) {
  if (line.trim() === "") continue;
  const frame = JSON.parse(line);
  if (frame.type === "hello") console.log(JSON.stringify({ type: "ready", id: frame.id }));
  if (frame.type === "prompt") {
    if (frame.message.includes("die")) process.exit(1);
    console.log(JSON.stringify({ type: "ack", id: frame.id, status: "active" }));
    console.log(JSON.stringify({ type: "turn_ended", status: "success", response: frame.message }));
  }
}
`;

let rig: Rig;
let client: Harness;
let drivers: string;
beforeEach(() => {
  rig = makeRig();
  drivers = join(rig.base, "drivers");
  mkdirSync(drivers, { recursive: true });
  const skills = join(rig.base, "skills", "demo");
  mkdirSync(skills, { recursive: true });
  writeFileSync(
    join(skills, "SKILL.md"),
    "---\nname: demo\ndescription: a demo skill\n---\nbody\n",
  );
  writeFileSync(join(rig.base, "dying.ts"), DYING);
  writeFileSync(
    join(drivers, "dying.json"),
    JSON.stringify({
      fap: 1,
      id: "dying",
      label: "dying",
      wire: "fap",
      command: ["bun", join(rig.base, "dying.ts")],
    }),
  );
  const refused = JSON.stringify({ refuse: { "session/resume": -32002, "session/load": -32002 } });
  writeFileSync(
    join(drivers, "losing.json"),
    JSON.stringify({
      fap: 1,
      id: "losing",
      label: "losing",
      wire: "acp",
      command: ["bun", FAKE_ACP],
      env: { FAKE_ACP: refused },
      acp: { versions: [1] },
    }),
  );
  client = connect({
    env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers },
    home: rig.base,
    skill_roots: [join(rig.base, "skills")],
  });
});
afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

const turnOf = async (thread: string) => {
  const read = ok(await client.thread_read({ thread, wait_ms: 30_000 }));
  return read.turn;
};

test("a first turn that never reached the agent leaves the skills line to the next message, once", async () => {
  configure(JSON.stringify({ skills: ["demo"], preamble: "Read the project notes." }));
  const made = ok(
    await client.thread_create({ harness: "dying", skills: [], prompt: "please die" }),
  );
  const thread = made.thread.thread;
  expect((await turnOf(thread))?.status).toBe("error");
  configure("not JSON anymore");

  ok(await client.thread_send({ thread, message: "second try" }));
  const second = await turnOf(thread);
  ok(await client.thread_send({ thread, message: "third" }));
  const third = await turnOf(thread);

  expect(second?.response).toStartWith(`Read the project notes.\n\n${line()}`);
  expect(second?.response).toEndWith("second try");
  expect(third?.response).toBe("third");
  expect(ok(await client.thread_read({ thread })).thread).toMatchObject({ skills: ["demo"] });
});

test("a first turn the agent answered uses the skills line up", async () => {
  const made = ok(
    await client.thread_create({ harness: "dying", skills: ["demo"], prompt: "hello" }),
  );
  const thread = made.thread.thread;
  expect((await turnOf(thread))?.response).toStartWith(line());

  ok(await client.thread_send({ thread, message: "again" }));

  expect((await turnOf(thread))?.response).toBe("again");
});

test("a preamble without skills survives an undelivered turn", async () => {
  configure(JSON.stringify({ preamble: "Read the notes." }));
  const { thread } = ok(await client.thread_create({ harness: "dying", prompt: "die" })).thread;
  expect((await turnOf(thread))?.status).toBe("error");
  ok(await client.thread_send({ thread, message: "retry" }));
  expect((await turnOf(thread))?.response).toBe("Read the notes.\n\nretry");
});

test("a session the agent no longer has ends the turn session_lost; the next runs in a new one with the skills line", async () => {
  configure(JSON.stringify({ preamble: "Start here." }));
  const made = ok(
    await client.thread_create({ harness: "losing", skills: ["demo"], prompt: "one" }),
  );
  const thread = made.thread.thread;
  const first = await turnOf(thread);
  const threadDir = join(
    first !== undefined && "result_path" in first ? first.result_path : "",
    "..",
    "..",
    "..",
  );
  const firstSession: unknown = JSON.parse(readFileSync(join(threadDir, "session.json"), "utf8"));

  ok(await client.thread_send({ thread, message: "two" }));
  const lost = await turnOf(thread);
  const forgotten = !existsSync(join(threadDir, "session.json"));
  ok(await client.thread_send({ thread, message: "three" }));
  const renewed = await turnOf(thread);
  const events = readFileSync(join(threadDir, "events.ndjson"), "utf8");

  expect(lost).toMatchObject({ status: "error", error_kind: "session_lost" });
  expect(lost?.next_action).toContain("new session");
  expect(forgotten).toBe(true);
  expect(renewed?.status).toBe("success");
  expect(renewed?.response).toContain(`Start here.\n\n${line()}`);
  expect(events).toContain("no longer had this thread's session");
  const secondSession: unknown = JSON.parse(readFileSync(join(threadDir, "session.json"), "utf8"));
  expect(secondSession).not.toEqual(firstSession);
});

test("first prompt merges default then explicit skills once and reports their origin", async () => {
  const skill = join(rig.base, "skills", "extra");
  mkdirSync(skill);
  writeFileSync(join(skill, "SKILL.md"), "---\nname: another\ndescription: another skill\n---\n");
  configure(JSON.stringify({ skills: ["demo", "demo"], preamble: "Start here." }));
  const { thread } = ok(
    await client.thread_create({
      harness: "dying",
      skills: ["another", "demo"],
      prompt: "first",
    }),
  ).thread;
  expect((await turnOf(thread))?.response).toBe(
    `Start here.\n\n${line().slice(0, -1)}, another (${join(skill, "SKILL.md")}).\n\nfirst`,
  );
  const audit = { default_skills: ["demo"], preamble: "Start here." };
  expect(ok(await client.thread_read({ thread })).thread).toMatchObject({
    ...audit,
    skills: ["demo", "another"],
  });
  expect(
    ok(await client.fleet({ machines: "local" })).nodes.find((row) => row.thread === thread),
  ).toMatchObject(audit);
});

test("malformed defaults refuse only prompted creates using them", async () => {
  configure("{");
  const create = { harness: "dying", prompt: "first" };
  expect(await client.thread_create(create)).toMatchObject({
    kind: "error",
    error: { code: "invalid_arguments", message: expect.stringContaining("defaults.json") },
  });
  const opted = ok(await client.thread_create({ ...create, defaults: false, skills: ["demo"] }));
  expect((await turnOf(opted.thread.thread))?.response).toBe(`${line()}\n\nfirst`);
  expect(ok(await client.thread_create({ harness: "dying" })).thread.turns).toBe(0);
  expect(await client.thread_create({ harness: "dying", skills: [] })).toMatchObject({
    kind: "error",
    error: { code: "invalid_arguments", message: expect.stringContaining("prompt") },
  });
});

test("a configured skill absent from the selected handover refuses rather than naming a nonexistent path", async () => {
  configure(JSON.stringify({ skills: ["demo"] }));
  const create = { harness: "dying", prompt: "first", handover: { exclude: ["demo"] } };
  expect(await client.thread_create(create)).toMatchObject({
    kind: "error",
    error: { code: "invalid_arguments", message: expect.stringContaining("demo") },
  });
  const opted = ok(await client.thread_create({ ...create, defaults: false }));
  expect((await turnOf(opted.thread.thread))?.response).toBe("first");
});

test("an adopted session the agent lost is never replaced unasked", async () => {
  const made = ok(await client.thread_create({ harness: "losing", session: "adopted-session-1" }));
  const thread = made.thread.thread;

  ok(await client.thread_send({ thread, message: "one" }));
  const lost = await turnOf(thread);
  ok(await client.thread_send({ thread, message: "two" }));
  const again = await turnOf(thread);

  expect(lost).toMatchObject({ status: "error", error_kind: "session_lost" });
  expect(lost?.next_action).toContain("never replaced");
  expect(again).toMatchObject({ status: "error", error_kind: "session_lost" });
});

test("a retracted follow-up cannot consume the next session replacement notice", async () => {
  configure(JSON.stringify({ preamble: "Start here." }));
  const { thread } = ok(
    await client.thread_create({ harness: "losing", skills: ["demo"], prompt: "one" }),
  ).thread;
  expect((await turnOf(thread))?.status).toBe("success");
  ok(await client.thread_send({ thread, message: "lose session" }));
  expect((await turnOf(thread))?.error_kind).toBe("session_lost");
  await quietAll(client);

  // Publish without starting a runner so retract deterministically wins the claim.
  const dir = join(client.settings.stateDir, "threads", thread);
  const queued = await openTurn(dir, { message: "never delivered", model: "test" });
  expect(ok(await client.thread_retract({ thread, turn_id: queued.turn_id })).retracted).toBe(true);
  ok(await client.thread_send({ thread, message: "retry" }));
  const renewed = await turnOf(thread);
  expect(renewed?.status).toBe("success");
  expect(renewed?.response).toContain(`Start here.\n\n${line()}`);
  const events = readFileSync(join(dir, "events.ndjson"), "utf8");
  expect(events).toContain("no longer had this thread's session");
});

test("ACP block prompts carry the parent before skills on a fresh and a replacement session", async () => {
  const parent = { thread: "parent-thread-7" };
  const link = { type: "resource_link", uri: "file:///work/notes.txt", name: "notes.txt" };
  const content = [{ type: "text", text: "read" }, link];
  configure(JSON.stringify({ preamble: "Start here." }));
  const { thread } = ok(
    await client.thread_create({
      harness: "losing",
      parent,
      skills: ["demo"],
      content,
    }),
  ).thread;
  expect((await turnOf(thread))?.status).toBe("success");
  await quietAll(client);
  ok(await client.thread_send({ thread, message: "lose session" }));
  expect((await turnOf(thread))?.error_kind).toBe("session_lost");
  await quietAll(client);
  ok(await client.thread_send({ thread, content }));
  expect((await turnOf(thread))?.status).toBe("success");
  const prompts = rig.fake().flatMap(({ kind, text }) => {
    if (kind !== "stdin") return [];
    const frame: unknown = JSON.parse(text);
    if (!isRecord(frame) || frame["method"] !== "session/prompt") return [];
    const params = frame["params"];
    return isRecord(params) ? [params["prompt"]] : [];
  });
  const expected = [
    { type: "text", text: renderNative(parent) },
    { type: "text", text: `Start here.\n\n${line()}` },
    ...content,
  ];
  expect(prompts).toEqual([expected, expected]);
});

test("a resumed ACP session does not receive its parent twice", async () => {
  writeFileSync(
    join(drivers, "keeping.json"),
    JSON.stringify({
      fap: 1,
      id: "keeping",
      label: "keeping",
      wire: "acp",
      command: ["bun", FAKE_ACP],
      acp: { versions: [1] },
    }),
  );
  const parent = { thread: "parent-thread-7" };
  const { thread } = ok(
    await client.thread_create({ harness: "keeping", parent, prompt: "first" }),
  ).thread;
  expect((await turnOf(thread))?.response).toBe(`acp: ${renderNative(parent)}\n\nfirst`);
  await quietAll(client);
  ok(await client.thread_send({ thread, content: [{ type: "text", text: "next" }] }));
  expect((await turnOf(thread))?.response).toBe("acp: next");
});

for (const boundary of ["hello", "prompt"] as const) {
  test(`interrupt at ${boundary} consumes the first header only after dispatch`, async () => {
    const marker = join(rig.base, "seen");
    const agent = `import { existsSync, writeFileSync } from "node:fs";
      const marker = ${JSON.stringify(marker)};
      for await (const line of console) {
        const frame = JSON.parse(line);
        const tell = (value) => console.log(JSON.stringify(value));
        if (frame.type === "prompt") tell({ type: "ack", id: frame.id, status: "active" });
        if (frame.type === "${boundary}" && !existsSync(marker)) {
          writeFileSync(marker, "");
          continue;
        }
        if (frame.type === "hello") tell({ type: "ready", id: frame.id });
        if (frame.type === "abort") tell({ type: "turn_ended", status: "interrupted" });
        if (frame.type === "prompt") tell({ type: "turn_ended", status: "success", response: frame.message });
      }`;
    writeFileSync(join(rig.base, "dying.ts"), agent);
    configure(JSON.stringify({ preamble: "Start here." }));
    const { thread } = ok(
      await client.thread_create({ harness: "dying", skills: ["demo"], prompt: "first" }),
    ).thread;
    expect(await waitForFile(marker, WAIT_MS)).toBe(true);
    ok(await client.thread_interrupt({ thread }));
    expect((await turnOf(thread))?.status).toBe("interrupted");
    await quietAll(client);
    configure("not read on retry");
    ok(await client.thread_send({ thread, message: "retry" }));
    expect((await turnOf(thread))?.response).toBe(
      boundary === "hello" ? `Start here.\n\n${line()}\n\nretry` : "retry",
    );
    ok(await client.thread_send({ thread, message: "again" }));
    expect((await turnOf(thread))?.response).toBe("again");
  });
}

test("an interrupt marker before a queued retry does not consume its header", async () => {
  const { thread } = ok(
    await client.thread_create({ harness: "dying", skills: ["demo"], prompt: "die" }),
  ).thread;
  expect((await turnOf(thread))?.status).toBe("error");
  await quietAll(client);
  const dir = join(client.settings.stateDir, "threads", thread);
  const queued = await openTurn(dir, { message: "never sent", model: "test" });
  writeFileSync(turnFiles(dir, queued.turn_id).interrupt, "{}");
  ok(await client.thread_send({ thread, message: "retry" }));
  await quietAll(client);
  expect((await turnOf(thread))?.response).toBe(`${line()}\n\nretry`);
});
