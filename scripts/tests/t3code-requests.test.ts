import { expect, test } from "bun:test";
import type { Resolved, RequestAsk } from "../src/core/requests/requests.ts";
import type { Json } from "../src/core/disk/files.ts";
import type { PeerIo } from "../src/driver-kit/specs.ts";
import { followRun } from "../src/drivers/t3code/follow.ts";
import type { Session } from "../src/drivers/t3code/mcp.ts";
import { questionPeer } from "../src/drivers/t3code/peer.ts";

const QUESTION = {
  id: "q1",
  header: "Pick",
  question: "Which branch?",
  options: [{ label: "main", description: "the default" }],
};

const peerWith = (resolved: Resolved) => {
  const raised: RequestAsk[] = [];
  const io: PeerIo = {
    thread: {
      thread: "t",
      binary: "t3",
      cwd: "/work",
      model: "m",
      preset: "full-access",
      add_dirs: [],
      extra_args: [],
      env: {},
      hide: [],
    },
    raise: async (ask) => {
      raised.push(ask);
      return resolved;
    },
    ask: () => Promise.reject(new Error("unused")),
    notify: () => undefined,
    tell: () => undefined,
    controls: (async function* () {})(),
    ended: new AbortController().signal,
  };
  return { peer: questionPeer(io), raised };
};

const frame = {
  id: "t3-1",
  method: "t3/question",
  params: { runId: "r", requestId: "rq", questions: [QUESTION] },
};

test("a question T3 asks is a question request; the caller's choice goes back keyed by question id", async () => {
  const { peer, raised } = peerWith({ outcome: "answered", answer: { option_id: "main" } });

  const reply = await peer.serve(frame);

  expect(raised[0]).toMatchObject({
    request_kind: "question",
    approval_kind: "question",
    title: "Which branch?",
  });
  expect(raised[0]?.options).toEqual([
    { option_id: "main", name: "main", option_kind: "allow_once" },
  ]);
  expect(reply).toEqual({ id: "t3-1", result: { answers: { q1: "main" } } });
});

test("a question nobody answers goes back with no answers, as the preset declines it", async () => {
  const { peer } = peerWith({ outcome: "auto", answer: { declined: true } });

  expect(await peer.serve(frame)).toEqual({ id: "t3-1", result: { answers: {} } });
  expect(peer.serve({ method: "t3/item", params: {} })).toBeUndefined();
});

// A T3 thread that runs, asks, and then either finishes or waits on an approval.
const scripted = (ending: "question" | "approval") => {
  const calls: { readonly tool: string; readonly args: Json }[] = [];
  let waited = 0;
  const thread = (pending: number) => ({
    threadId: "t",
    title: "x",
    status: "running",
    pendingRequestCount: pending,
  });
  const session: Session = {
    version: "0.1.13",
    call: async (tool, args) => {
      calls.push({ tool, args });
      switch (tool) {
        case "t3_thread_wait":
          waited += 1;
          return {
            threadId: "t",
            runId: "r",
            status: waited === 1 ? "waiting" : "completed",
            timedOut: false,
          };
        case "t3_thread_read":
          return {
            thread: thread(waited === 1 ? 1 : 0),
            items: [],
            nextPosition: null,
            hasMore: false,
          };
        case "t3_pending_request":
          if (args["action"] === "list") return { requestIds: ending === "question" ? ["rq"] : [] };
          if (args["action"] === "read") return { requestId: "rq", questions: [QUESTION] };
          return { sequence: 1 };
        default:
          throw new Error(`unscripted ${tool}`);
      }
    },
  };
  return { session, calls };
};

test("the follow passes a question to the runner, answers T3 with its reply, and runs to the end", async () => {
  const { session, calls } = scripted("question");
  const said: Json[] = [];

  await followRun(
    session,
    { threadId: "t", runId: "r", floor: -1, structured: false },
    {
      emit: (sent) => said.push(sent),
      ask: async (method, params) => {
        said.push({ method, params });
        return { answers: { q1: "main" } };
      },
    },
  );

  expect(calls.find((call) => call.args["action"] === "respond")?.args).toMatchObject({
    requestId: "rq",
    answers: { q1: "main" },
  });
  expect(said.map((each) => each["method"])).toEqual(["t3/question", "t3/settled"]);
  expect(
    calls
      .filter((call) => call.tool === "t3_thread_wait")
      .every((call) => call.args["runId"] === "r"),
  ).toBe(true);
});

test("an approval waiting with no question to answer ends the follow with t3/approval", async () => {
  const { session } = scripted("approval");
  const said: Json[] = [];

  await followRun(
    session,
    {
      threadId: "t",
      runId: "r",
      floor: -1,
      structured: false,
      link: "https://app.t3.codes/threads/ENV/t",
    },
    {
      emit: (sent) => said.push(sent),
      ask: () => Promise.reject(new Error("no question was asked")),
    },
  );

  expect(said).toEqual([
    { method: "t3/approval", params: { runId: "r", link: "https://app.t3.codes/threads/ENV/t" } },
  ]);
});
