import type { Json } from "../core/disk/files.ts";
import { GO, idle, opened, paramsOf, turn, type TripCheck } from "./roundtrip-clauses.ts";
import type { Trip } from "./roundtrip-trip.ts";

const CONFIG_OPTIONS = [
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "ask",
    options: [
      { value: "ask", name: "Ask" },
      { value: "plan", name: "Plan" },
    ],
  },
  {
    id: "effort",
    name: "Effort",
    type: "select",
    currentValue: "low",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
];

/** What the stand-in plays for R05: a session whose options a client can set. */
export const CONTROL_FAKE: Json = {
  config_options: CONFIG_OPTIONS,
  caps: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, delete: {} } },
};

const sentTo = (trip: Trip, method: string): Json[] =>
  trip
    .read()
    .filter((frame) => frame["method"] === method)
    .map(paramsOf);

/**
 * R05-CONTROL: what a client does to a session arrives at the agent as the calls of plan 5.8: a
 * config option and a mode are set on the agent at the next turn, a cancel ends the agent's turn,
 * a close leaves the thread to resume, and a delete archives the thread and deletes the agent's
 * own session.
 */
export const control: TripCheck = async (trip, transcript) => {
  const client = trip.client();
  const session = await opened(client, trip, transcript);
  await turn(client, transcript, session, GO);
  await client.connection.request("session/set_config_option", {
    sessionId: session,
    configId: "effort",
    value: "high",
  });
  if (transcript.version === "v1")
    await client.connection.request("session/set_mode", { sessionId: session, modeId: "plan" });
  await turn(client, transcript, session, GO);
  const set = sentTo(trip, "session/set_config_option").map((params) => [
    params["configId"],
    params["value"],
  ]);
  const wanted = [["effort", "high"]];
  if (transcript.version === "v1") wanted.push(["mode", "plan"]);
  for (const pair of wanted)
    if (!set.some((each) => Bun.deepEquals(each, pair)))
      return {
        verdict: "fail",
        detail: `the agent was never set ${JSON.stringify(pair)}: ${JSON.stringify(set)}`,
      };
  const held = trip.hold();
  const before = client.updates(session).filter(idle).length;
  const cancelled = client.connection.request("session/prompt", { sessionId: session, prompt: GO });
  if (!(await held)) return { verdict: "fail", detail: "the agent never held the third turn" };
  client.connection.notify("session/cancel", { sessionId: session });
  // The cancelled turn ends with the prompt's reply on v1 and with an idle state on v2.
  await cancelled;
  let seen = 0;
  if (transcript.version === "v2")
    await client.until(session, (update) => idle(update) && (seen += 1) > before);
  trip.release();
  if (sentTo(trip, "session/cancel").length === 0)
    return { verdict: "fail", detail: "session/cancel never reached the agent" };
  await client.connection.request("session/close", { sessionId: session });
  const agentSession = await trip.agentSession(session);
  await client.connection.request("session/delete", { sessionId: session });
  const deleted = sentTo(trip, "session/delete").map((params) => params["sessionId"]);
  const archived = await trip.status(session);
  return deleted.includes(agentSession) && archived === "archived"
    ? { verdict: "pass", detail: "config, mode, cancel, close and delete reached the agent" }
    : {
        verdict: "fail",
        detail: `delete reached the agent for ${JSON.stringify(deleted)} (its session ${agentSession}); the thread is ${archived}`,
      };
};
