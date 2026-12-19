import { isRecord, type Json } from "../core/disk/files.ts";
import type { Judged } from "./clause.ts";
import type { Client, Trip } from "./roundtrip-trip.ts";
import type { Transcript } from "./roundtrip-transcript.ts";

// The round-trip clauses that compare what crossed the face with what the other end sent (plan
// 7.3). Session ids differ by design (the agent's session is not the editor's thread), so only the
// payloads are compared, and those must be equal: no field dropped, renamed or added.

export type TripCheck = (trip: Trip, transcript: Transcript) => Promise<Judged>;

const initialize = (transcript: Transcript): Json =>
  transcript.version === "v1"
    ? {
        protocolVersion: 1,
        clientCapabilities: transcript.client_capabilities,
        clientInfo: { name: "roundtrip", version: "1" },
      }
    : {
        protocolVersion: 2,
        info: { name: "roundtrip", version: "1" },
        capabilities: transcript.client_capabilities,
      };

export const GO = [{ type: "text", text: "go" }];

export const opened = async (
  client: Client,
  trip: Trip,
  transcript: Transcript,
): Promise<string> => {
  await client.connection.request("initialize", initialize(transcript));
  const made = await client.connection.request("session/new", { cwd: trip.dir, mcpServers: [] });
  return String(made["sessionId"]);
};

export const idle = (update: Json): boolean =>
  update["sessionUpdate"] === "state_update" && update["state"] === "idle";

// One turn: on v1 its reply ends it, on v2 the `idle` state that follows the reply does.
export const turn = async (
  client: Client,
  transcript: Transcript,
  session: string,
  prompt: readonly Json[],
): Promise<void> => {
  const before = client.updates(session).filter(idle).length;
  await client.connection.request("session/prompt", { sessionId: session, prompt });
  if (transcript.version === "v1") return;
  // The idle state that ends this turn, not one an earlier turn already sent.
  let seen = 0;
  await client.until(session, (update) => idle(update) && (seen += 1) > before);
};

export const paramsOf = (frame: Json): Json => (isRecord(frame["params"]) ? frame["params"] : {});

// A child's session id is a session id too: the face names the child by its thread (fap#11), so
// the payloads are compared without it, and the ids are checked apart: each agent child id must
// name one thread, and each thread one agent child id, both ways.
const isChild = (update: unknown): update is Json =>
  isRecord(update) && update["sessionUpdate"] === "subagent_update";
const payload = (update: Json): Json =>
  isChild(update)
    ? Object.fromEntries(Object.entries(update).filter(([key]) => key !== "sessionId"))
    : update;

/** Where the face's child ids and the agent's fail to map one to one, or undefined. */
export const childIdProblem = (
  got: readonly unknown[],
  want: readonly unknown[],
): string | undefined => {
  const toThread = new Map<unknown, unknown>();
  const toNative = new Map<unknown, unknown>();
  for (const [at, sent] of want.entries()) {
    const told = got[at];
    if (!isChild(sent) || !isChild(told)) continue;
    const native = sent["sessionId"];
    const thread = told["sessionId"];
    if (typeof thread !== "string" || thread === "")
      return `child ${String(native)} at ${at} reached the client with no thread id`;
    if ((toThread.get(native) ?? thread) !== thread)
      return `child ${String(native)} named two threads: ${String(toThread.get(native))} and ${thread}`;
    if ((toNative.get(thread) ?? native) !== native)
      return `thread ${thread} named two children: ${String(toNative.get(thread))} and ${String(native)}`;
    toThread.set(native, thread);
    toNative.set(thread, native);
  }
  return undefined;
};

const sentUpdates = (trip: Trip): Json[] =>
  trip
    .sent()
    .filter((frame) => frame["method"] === "session/update")
    .map((frame) => paramsOf(frame)["update"])
    .filter(isRecord);

export const compared = (
  what: string,
  got: readonly unknown[],
  want: readonly unknown[],
): Judged => {
  const at = Array.from({ length: Math.max(got.length, want.length) }, (_, index) => index).find(
    (index) => !Bun.deepEquals(got[index], want[index], true),
  );
  if (at === undefined) return { verdict: "pass", detail: `${got.length} ${what} equal` };
  return {
    verdict: "fail",
    detail: `${what} differ at ${at}: got ${JSON.stringify(got[at])}, sent ${JSON.stringify(want[at])}`,
  };
};

/** R02-UPDATES: every update the agent sent in a turn reaches the client equal, in order. */
export const updates: TripCheck = async (trip, transcript) => {
  const client = trip.client();
  const session = await opened(client, trip, transcript);
  await turn(client, transcript, session, GO);
  const got = client.updates(session);
  const sent = sentUpdates(trip);
  const ids = childIdProblem(got, sent);
  if (ids !== undefined) return { verdict: "fail", detail: ids };
  return compared("updates", got.map(payload), sent.map(payload));
};

/** R03-CONTENT: every block the client sent reaches the agent equal. */
export const content: TripCheck = async (trip, transcript) => {
  const client = trip.client();
  const session = await opened(client, trip, transcript);
  await turn(client, transcript, session, transcript.prompt);
  const prompts = trip
    .read()
    .filter((frame) => frame["method"] === "session/prompt")
    .map((frame) => paramsOf(frame)["prompt"]);
  const [received] = prompts;
  return compared("blocks", Array.isArray(received) ? received : [], transcript.prompt);
};

const USER = ["user_message", "user_message_chunk"];

/**
 * R06-REPLAY: a second client that loads the session (v1), or resumes it from the start (v2),
 * receives the history the agent sent, equal and in order, headed by the prompt it was asked when
 * the agent itself sent no user message; on v2 `replay_complete` ends the history.
 */
export const replay: TripCheck = async (trip, transcript) => {
  const first = trip.client();
  const session = await opened(first, trip, transcript);
  await turn(first, transcript, session, GO);
  const second = trip.client();
  await second.connection.request("initialize", initialize(transcript));
  const where = { sessionId: session, cwd: trip.dir, mcpServers: [] };
  if (transcript.version === "v1") await second.connection.request("session/load", where);
  else
    await second.connection.request("session/resume", { ...where, replayFrom: { type: "start" } });
  const sent = sentUpdates(trip);
  const told = sent.some((update) => USER.includes(String(update["sessionUpdate"])));
  const prompt = {
    sessionUpdate: "user_message_chunk",
    ...(transcript.version === "v2" ? { messageId: "t0001" } : {}),
    content: { type: "text", text: "go" },
  };
  const received = second.updates(session);
  // The transcript plays a replay_complete of its own; the face's is the last one.
  const ends = received.findLastIndex((update) => update["sessionUpdate"] === "replay_complete");
  const history = transcript.version === "v1" ? received : received.slice(0, ends);
  if (transcript.version === "v2" && ends === -1)
    return { verdict: "fail", detail: "the resume sent no replay_complete" };
  const want = told ? sent : [prompt, ...sent];
  const ids = childIdProblem(history, want);
  if (ids !== undefined) return { verdict: "fail", detail: ids };
  return compared("replayed updates", history.map(payload), want.map(payload));
};

// The `_meta` values of a capability object, by the dotted path of the object that holds each.
const metas = (value: unknown, at = ""): [string, unknown][] => {
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([name, inner]): [string, unknown][] =>
    name === "_meta" ? [[at, inner]] : metas(inner, at === "" ? name : `${at}.${name}`),
  );
};

/**
 * R01-CAPS: both sides' capabilities, with their `_meta`, cross the face at the same paths. The
 * client receives the agent's own capability objects whole; the agent receives, at each path the
 * host declares, the `_meta` the client gave that path, and no `_meta` the client did not give.
 */
export const capabilities: TripCheck = async (trip, transcript) => {
  const client = trip.client();
  const answer = await client.connection.request("initialize", initialize(transcript));
  const field = transcript.version === "v1" ? "agentCapabilities" : "capabilities";
  const toClient = compared("agent capabilities", [answer[field]], [transcript.agent_capabilities]);
  if (toClient.verdict !== "pass") return toClient;
  const made = await client.connection.request("session/new", { cwd: trip.dir, mcpServers: [] });
  await turn(client, transcript, String(made["sessionId"]), GO);
  const initializes = trip.read().filter((frame) => frame["method"] === "initialize");
  const declared = paramsOf(initializes.at(-1) ?? {})[
    transcript.version === "v1" ? "clientCapabilities" : "capabilities"
  ];
  const given = new Map(metas(transcript.client_capabilities));
  const sent = metas(declared);
  if (sent.length === 0) return { verdict: "fail", detail: "the agent was declared no _meta" };
  return compared(
    "client _meta",
    sent.map(([at, meta]) => [at, meta]),
    sent.map(([at]) => [at, given.get(at)]),
  );
};
