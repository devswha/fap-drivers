import type { Json } from "../core/disk/files.ts";
import { GO, compared, opened, paramsOf, turn, type TripCheck } from "./roundtrip-clauses.ts";
import type { Transcript } from "./roundtrip-transcript.ts";

// What R04 has the agent ask on each version, and what the client stand-in answers each with.
const META = { _meta: { "example.com/key": "request" } };
const FORM = {
  sessionId: "$sessionId",
  message: "What name?",
  mode: "form",
  requestedSchema: { type: "object", properties: { name: { type: "string" } } },
  ...META,
};
const URL_MODE = {
  sessionId: "$sessionId",
  message: "Sign in at the page",
  mode: "url",
  url: "https://example.com/sign-in",
  elicitationId: "elicit-1",
  ...META,
};
const OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once", ...META },
  { optionId: "reject", name: "Reject", kind: "reject_once" },
];
const TOOL = { toolCallId: "call-r4", title: "Edit a.ts", kind: "edit" };
const PERMISSION: Readonly<Record<Transcript["version"], Json>> = {
  v1: { sessionId: "$sessionId", toolCall: TOOL, options: OPTIONS, ...META },
  v2: {
    sessionId: "$sessionId",
    title: "Edit a.ts",
    description: "The agent edits a.ts",
    subject: { type: "tool_call", toolCall: TOOL },
    options: OPTIONS,
    ...META,
  },
};

const REQUEST_ID_PREFIX = "r4-";

/** What the agent asks in R04, as its script steps (tests/support/fake-acp-script.ts). */
export const requestScript = (version: Transcript["version"]): Json[] =>
  [
    ["session/request_permission", PERMISSION[version]],
    ["elicitation/create", FORM],
    ["elicitation/create", URL_MODE],
  ].map(([method, params], at) => ({
    send: { jsonrpc: "2.0", id: `${REQUEST_ID_PREFIX}${at}`, method, params },
  }));

const REPLIES: readonly Json[] = [
  { outcome: { outcome: "selected", optionId: "allow" } },
  { action: "accept", content: { name: "harness" } },
  { action: "accept" },
];

const withoutSession = (params: Json): Json =>
  Object.fromEntries(Object.entries(params).filter(([key]) => key !== "sessionId"));

/**
 * R04-REQUESTS: each request the agent makes of its client (a permission request, a form and a URL
 * elicitation) reaches the client stand-in equal but for its session id, and the reply the client
 * gives each reaches the agent equal.
 */
export const requests: TripCheck = async (trip, transcript) => {
  const asked: Json[] = [];
  const client = trip.client((method, params) => {
    asked.push({ method, params: withoutSession(params) });
    const reply = REPLIES[asked.length - 1];
    return reply === undefined
      ? Promise.reject(new Error("no reply left"))
      : Promise.resolve(reply);
  });
  const session = await opened(client, trip, transcript);
  await turn(client, transcript, session, GO);
  const sent = trip
    .sent()
    .filter((frame) => typeof frame["id"] === "string" && frame["id"].startsWith(REQUEST_ID_PREFIX))
    .map((frame) => ({ method: frame["method"], params: withoutSession(paramsOf(frame)) }));
  const askedOk = compared("requests", asked, sent);
  if (askedOk.verdict !== "pass") return askedOk;
  const answered = trip
    .read()
    .filter((frame) => typeof frame["id"] === "string" && frame["id"].startsWith(REQUEST_ID_PREFIX))
    .map((frame) => frame["result"]);
  return compared("replies", answered, REPLIES);
};
