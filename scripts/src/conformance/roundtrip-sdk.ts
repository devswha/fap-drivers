import * as v1 from "@agentclientprotocol/sdk";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2";
import type { Judged } from "./clause.ts";
import type { TripCheck } from "./roundtrip-clauses.ts";

// R07-SDK-CLIENT: the official ACP TypeScript SDK's client, a development dependency pinned in
// package.json, completes a session against the face on each version: it negotiates, opens a
// session, sends a prompt, reads the agent's answer and sees the turn end, and lists the session.
// The SDK checks every frame the face writes against its own schema as it reads it.

const ANSWER = "acp: hi";

const isText = (value: unknown): value is { readonly text: string } =>
  typeof value === "object" && value !== null && "text" in value && typeof value.text === "string";

const judged = (version: string, text: string, ended: string, listed: boolean): Judged =>
  text.includes(ANSWER) && ended === "end_turn" && listed
    ? { verdict: "pass", detail: `${version}: answered and ended end_turn` }
    : {
        verdict: "fail",
        detail: `${version}: text ${JSON.stringify(text)}, ended ${ended}, listed ${String(listed)}`,
      };

const onV1: TripCheck = async (trip) => {
  const face = trip.start();
  return v1
    .client({ name: "roundtrip" })
    .connectWith(v1.ndJsonStream(face.stdin, face.stdout), async (cx) => {
      await cx.request(v1.methods.agent.initialize, {
        protocolVersion: v1.PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "roundtrip", version: "1" },
      });
      return cx.buildSession(trip.dir).withSession(async (session) => {
        const replied = session.prompt("hi");
        const text = await session.readText();
        const { stopReason } = await replied;
        const listed = await cx.request(v1.methods.agent.session.list, { cwd: trip.dir });
        const found = listed.sessions.some((each) => each.sessionId === session.sessionId);
        return judged("v1", text, stopReason, found);
      });
    });
};

const onV2: TripCheck = async (trip) => {
  const face = trip.start();
  return v2
    .client({ name: "roundtrip" })
    .connectWith(v2.ndJsonStream(face.stdin, face.stdout), async (cx) => {
      await cx.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "roundtrip", version: "1" },
        capabilities: {},
      });
      return cx.buildSession(trip.dir).withSession(async (session) => {
        await session.prompt("hi");
        let text = "";
        // The SDK reads the `idle` state update that ends the turn as its `stop` message.
        for (;;) {
          const message = await session.nextUpdate();
          if (message.kind === "stop") {
            const listed = await cx.request(v2.methods.agent.session.list, { cwd: trip.dir });
            const found = listed.sessions.some((each) => each.sessionId === session.sessionId);
            return judged("v2", text, String(message.stopReason), found);
          }
          const { update } = message;
          const said: unknown =
            update.sessionUpdate === "agent_message_chunk" ? update.content : undefined;
          if (isText(said)) text += said.text;
        }
      });
    });
};

export const sdkClient: TripCheck = async (trip, transcript) => {
  const first = await onV1(trip, transcript);
  if (first.verdict !== "pass") return first;
  const second = await onV2(trip, transcript);
  return second.verdict === "pass"
    ? { verdict: "pass", detail: `${first.detail}; ${second.detail}` }
    : second;
};
