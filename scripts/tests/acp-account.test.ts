import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { parseFacts } from "../src/conformance/protocol.ts";
import { isRecord } from "../src/core/disk/files.ts";
import { ok, refusal, testEnv, WAIT_MS } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A11 and A17 on v1, the calls that need no thread: the agent's own sessions listed a page at a
// time and deleted, a sign-in by an agent method sent as `authenticate` and one by a terminal
// method answered as the command to run with nothing run, and a sign-out; each refused
// `unsupported` when the agent does not advertise it, before anything is sent.

const FAKE_ACP = join(import.meta.dir, "support", "fake-acp.ts");
const SESSIONS = [{ sessionId: "s1", cwd: "/w", title: "first" }];
const METHODS = [
  { id: "key", name: "API key" },
  {
    id: "tui",
    name: "Sign in in a terminal",
    type: "terminal",
    args: ["--login"],
    env: { NODE_OPTIONS: "--x", MODE: "a" },
  },
];

let rig: Rig;
let client: Harness;
const start = (
  fake: object,
  env: Record<string, string> = {},
  secrets: Record<string, string> = {},
) => {
  const drivers = join(rig.base, "drivers");
  mkdirSync(drivers, { recursive: true });
  const spec = { fap: 1, id: "agent", label: "An ACP stand-in", wire: "acp", command: [FAKE_ACP] };
  writeFileSync(join(drivers, "agent.json"), JSON.stringify(spec));
  rig.set("FAKE_ACP", JSON.stringify(fake));
  rig.set("HARNESS_KIT_RECORD", join(rig.base, "facts.ndjson"));
  client = connect({
    env: { ...testEnv(rig), ...env, FAP_DRIVERS_PATH: drivers },
    secrets,
    home: rig.base,
  });
};
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => {
  rig.dispose();
});

const sent = async (method: string) =>
  parseFacts(await Bun.file(join(rig.base, "facts.ndjson")).text()).flatMap((fact) => {
    if (fact.kind !== "stdin") return [];
    const frame: unknown = JSON.parse(fact.text);
    return isRecord(frame) && frame["method"] === method ? [frame["params"]] : [];
  });

test("an agent's own sessions are listed a page at a time and deleted", async () => {
  start({
    caps: { sessionCapabilities: { list: {}, delete: {} } },
    sessions: SESSIONS,
    next_cursor: "page-2",
  });
  const first = ok(await client.sessions({ harness: "agent", cwd: "/w" }));
  const second = ok(await client.sessions({ harness: "agent", cursor: "page-2" }));
  const deleted = ok(await client.session_delete({ harness: "agent", session_id: "s1" }));
  expect({
    first: { sessions: first["sessions"], next: first["next_cursor"] },
    second: second["next_cursor"],
    deleted: deleted["deleted"],
    asked: await sent("session/list"),
    removed: await sent("session/delete"),
  }).toEqual({
    first: { sessions: [{ session_id: "s1", cwd: "/w", title: "first" }], next: "page-2" },
    second: undefined,
    deleted: true,
    asked: [{ cwd: "/w" }, { cwd: client.settings.workspace, cursor: "page-2" }],
    removed: [{ sessionId: "s1" }],
  });
});

test("an agent that advertises neither list nor delete is refused before anything is sent", async () => {
  start({ caps: {} });
  const listed = await client.sessions({ harness: "agent" });
  const deleted = await client.session_delete({ harness: "agent", session_id: "s1" });
  expect({
    listed: refusal(listed).code,
    deleted: refusal(deleted).code,
    asked: [...(await sent("session/list")), ...(await sent("session/delete"))],
  }).toEqual({ listed: "unsupported", deleted: "unsupported", asked: [] });
});

test("connect supplies the login environment without changing the shared probe", async () => {
  const value = crypto.randomUUID();
  const fake = { auth_methods: METHODS, require_env: "ACP_TEST_LOGIN" };
  start(fake, { ACP_TEST_LOGIN: value });
  const login = ok(await client.account_login({ harness: "agent", method_id: "key" }));
  expect(login).toMatchObject({ method_id: "key", signed_in: true });
  expect(await sent("authenticate")).toEqual([{ methodId: "key" }]);

  start(fake);
  expect(refusal(await client.account_login({ harness: "agent" })).code).toBe(
    "harness_unavailable",
  );
  const probes = join(rig.base, "state", "probes", "acp");
  const cached = readdirSync(probes).map((file) => readFileSync(join(probes, file), "utf8"));
  expect(cached).toHaveLength(1);
  expect(cached.join("")).not.toContain(value);
  expect(cached.map((text) => JSON.parse(text))).toMatchObject([
    { answer: { _meta: { hasEnv: false } } },
  ]);
});

test("a forwarded account login hands the value to the receiving agent", async () => {
  start({ auth_methods: METHODS, require_env: "ACP_TEST_LOGIN" });
  const reach = makeReach(rig, "ssh");
  const caller = reach.client({
    FAP_DRIVERS_PATH: join(rig.base, "drivers"),
    ACP_TEST_LOGIN: crypto.randomUUID(),
  });
  const login = await caller.device("far-box").account_login({ harness: "agent" });
  expect(ok(login)).toMatchObject({ method_id: "key", signed_in: true });
});

test("the agent gets the same environment for sessions, sign-out, status and models", async () => {
  start(
    {
      require_env: "ACP_TEST_LOGIN",
      caps: {
        auth: { logout: {}, status: {} },
        sessionCapabilities: { list: {}, delete: {}, options: {} },
      },
      auth_state: "authenticated",
      sessions: SESSIONS,
    },
    { ACP_TEST_LOGIN: crypto.randomUUID() },
  );
  const agent = { harness: "agent" };
  expect(ok(await client.sessions(agent))["sessions"]).toHaveLength(1);
  expect(ok(await client.session_delete({ ...agent, session_id: "s1" }))["deleted"]).toBe(true);
  expect(ok(await client.models(agent)).models.some(({ id }) => id === "m-a")).toBe(true);
  const rows = ok(await client.harnesses({ account: true })).harnesses;
  expect(rows.find(({ id }) => id === "agent")?.account?.signed_in).toBe(true);
  expect(ok(await client.account_logout(agent))["signed_out"]).toBe(true);
});

test("authentication and status errors cannot echo a connect value", async () => {
  const value = crypto.randomUUID();
  start(
    {
      auth_methods: METHODS,
      caps: { auth: { status: {} } },
      require_env: "ACP_TEST_LOGIN",
      refuse: { authenticate: -32603, "auth/status": -32603 },
    },
    {},
    { ACP_TEST_LOGIN: value },
  );
  const result = await client.account_login({ harness: "agent" });
  expect(refusal(result).code).toBe("harness_unavailable");
  expect(JSON.stringify(result)).toContain("<handed value>");
  expect(JSON.stringify(result)).not.toContain(value);
  const rows = ok(await client.harnesses({ account: true })).harnesses;
  const account = rows.find(({ id }) => id === "agent")?.account;
  expect(account?.detail).toContain("<handed value>");
  expect(account?.detail).not.toContain(value);
});

test("signing in by an agent method sends authenticate; a terminal method runs nothing", async () => {
  start({ caps: { auth: { logout: {} } }, auth_methods: METHODS });
  const agent = ok(await client.account_login({ harness: "agent" }));
  const terminal = ok(await client.account_login({ harness: "agent", method_id: "tui" }));
  const unknown = await client.account_login({ harness: "agent", method_id: "nope" });
  const out = ok(await client.account_logout({ harness: "agent" }));
  expect({
    agent,
    terminal,
    unknown: refusal(unknown).code,
    out,
    authenticated: await sent("authenticate"),
    logouts: (await sent("logout")).length,
  }).toMatchObject({
    agent: { method_type: "agent", method_id: "key" },
    terminal: {
      method_type: "terminal",
      method_id: "tui",
      env: { NODE_OPTIONS: "--x", MODE: "a" },
      flagged: ["NODE_OPTIONS"],
    },
    unknown: "invalid_arguments",
    out: { signed_out: true },
    authenticated: [{ methodId: "key" }],
    logouts: 1,
  });
});

test("an agent that wants a sign-in at a prompt ends that turn auth_required", async () => {
  start({ caps: {}, refuse: { "session/prompt": -32000 } });
  const thread = ok(await client.thread_create({ harness: "agent", prompt: "one" })).thread.thread;
  const read = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  expect({
    status: read.turn?.status,
    kind: read.turn?.error_kind,
    next: read.turn?.next_action?.includes("account_login") === true,
  }).toEqual({ status: "error", kind: "auth_required", next: true });
});

test("adopting a session on a v1 agent that neither loads nor resumes is adopt_unsupported", async () => {
  // A v2 agent always resumes, so only an agent that serves v1 alone can refuse an adoption.
  start({ caps: {}, versions: [1] });
  const refused = await client.thread_create({ harness: "agent", session: "theirs" });
  expect(refused.kind === "error" ? JSON.stringify(refused.error.details) : "ok").toContain(
    "adopt_unsupported",
  );
});

test("models asks no agent that does not offer session/options", async () => {
  start({ caps: {} });
  const unlisted = await client.models({ harness: "agent", refresh: true });
  expect(refusal(unlisted).code).toBe("unsupported");
  expect(await sent("session/options")).toEqual([]);
});

test("an agent's error to a call without a thread is a refusal, never a throw", async () => {
  start({ caps: { sessionCapabilities: { delete: {} } }, refuse: { "session/delete": -32002 } });
  const deleted = await client.session_delete({ harness: "agent", session_id: "s1" });
  expect(refusal(deleted)).toMatchObject({ code: "harness_unavailable" });
});

test("a sign-out the agent does not advertise is refused", async () => {
  start({ caps: {}, auth_methods: METHODS });
  expect(refusal(await client.account_logout({ harness: "agent" })).code).toBe("unsupported");
});

test("an agent that wants a sign-in ends the turn auth_required, naming account_login", async () => {
  start({ caps: {}, refuse_new: -32000 });
  const thread = ok(await client.thread_create({ harness: "agent", prompt: "one" })).thread.thread;
  const read = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  expect({
    status: read.turn?.status,
    kind: read.turn?.error_kind,
    said: read.turn?.next_action?.includes("account_login") === true,
  }).toEqual({ status: "error", kind: "auth_required", said: true });
});

test("a session an open thread of the harness holds is not adopted again", async () => {
  start({ caps: { loadSession: true } });
  ok(await client.thread_create({ harness: "agent", session: "theirs" }));
  const again = await client.thread_create({ harness: "agent", session: "theirs" });
  expect(refusal(again)).toEqual({ code: "invalid_arguments", reason: "session_held" });
});
