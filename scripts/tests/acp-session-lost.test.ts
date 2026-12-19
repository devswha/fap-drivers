import { expect, test } from "bun:test";
import type { Json } from "../src/core/disk/files.ts";
import type { ThreadContext } from "../src/driver-kit/contract.ts";
import { StartRefused, type Ask, type Frame } from "../src/driver-kit/specs.ts";
import { readInitialize } from "../src/wire/acp/negotiate.ts";
import { openSession } from "../src/wire/acp/session.ts";

// A session the agent no longer has (-32002 to a resume) ends the start session_lost, never a
// sign-in; the session that replaces it is a new one, whose cost total starts again at 0 (code-yeongyu/fap-drivers#9).

const thread = (session?: ThreadContext["session"]): ThreadContext => ({
  thread: "t",
  binary: "agent",
  cwd: "/work",
  model: "default",
  preset: "full-access",
  add_dirs: [],
  extra_args: [],
  env: {},
  hide: [],
  ...(session === undefined ? {} : { session }),
});

const agent = (refuse: number) => {
  const sent: string[] = [];
  const ask: Ask = (make) => {
    const { send } = make(`h${sent.length}`);
    const method = String(send["method"]);
    sent.push(method);
    const answer: Frame =
      method === "session/resume"
        ? { jsonrpc: "2.0", id: send["id"], error: { code: refuse, message: "unknown session" } }
        : {
            jsonrpc: "2.0",
            id: send["id"],
            result: method === "session/new" ? { sessionId: "s2" } : {},
          };
    return Promise.resolve(answer);
  };
  return { ask, sent };
};

const initialized = readInitialize({
  protocolVersion: 1,
  agentCapabilities: { sessionCapabilities: { resume: {} } },
} satisfies Json);

test("a resume the agent answers -32002 ends the start session_lost, with what to do", async () => {
  const { ask } = agent(-32002);

  const opened = openSession(
    ask,
    thread({ id: "s1", cost_usd: 4.2 }),
    initialized,
    undefined,
    "v1",
  );

  const error = await opened.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(StartRefused);
  expect(error).toMatchObject({ kind: "session_lost" });
  expect(error instanceof StartRefused ? error.next_action : "").toContain("new session");
});

test("a resume refused for a sign-in stays auth_required", async () => {
  const { ask } = agent(-32000);

  const error = await openSession(ask, thread({ id: "s1" }), initialized, undefined, "v1").then(
    () => undefined,
    (thrown: unknown) => thrown,
  );

  expect(error).toMatchObject({ kind: "auth_required" });
});

test("the session that replaces a lost one is new, and its cost total starts at 0", async () => {
  const { ask, sent } = agent(-32002);

  const session = await openSession(ask, thread(), initialized, undefined, "v1");

  expect(sent).toEqual(["session/new"]);
  expect(session.id).toBe("s2");
  expect(session.cost.usd).toBe(0);
});
