import { isRecord } from "../../core/disk/files.ts";
import type { VocabularyBody } from "../../core/events/vocabulary.ts";
import type {
  HarnessEvent,
  Recorded,
  ThreadContext,
  TurnInput,
} from "../../driver-kit/contract.ts";
import type { AcpBlock } from "../../driver-kit/fap-spec.ts";
import { StartRefused, type Ask, type RpcCommand, type RpcSpec } from "../../driver-kit/specs.ts";
import { replayer, type Replayer } from "./adopt.ts";
import { entityCanceller, type EntityCanceller } from "./entity.ts";
import { call, errorOf, isReplyTo, request } from "./jsonrpc.ts";
import { initializeParams, readInitialize, versionProblem } from "./negotiate.ts";
import type { AcpVersion } from "./capabilities.ts";
import { acpPeer, servedClient } from "./peer.ts";
import { childEvent, type Children } from "./children.ts";
import { promptBlocks, ungranted } from "./prompt.ts";
import { cancelSession, closeSession, openSession, type Session } from "./session.ts";
import { recoverTurn } from "./recover.ts";
import { extensionsOf, finishTurn, reduceTurn, settledTurn, type AcpTurn } from "./turn.ts";
import { newFold } from "./updates.ts";
import { acpEncoded } from "./encoded.ts";

// The generic ACP wire as a spec for the kit, on one version: one agent process per runner,
// `initialize` as its ready signal, a session opened per child, a turn per `session/prompt`
// (turn.ts says how each version ends it), and every `session/update` of the turn's session folded
// into one event of the entity vocabulary.

export type { AcpTurn } from "./turn.ts";

const vocabulary = (event: VocabularyBody): HarnessEvent => ({ type: "vocabulary", event });

type Identity = Omit<RpcSpec<AcpTurn>, keyof Wire>;
type Wire = Pick<
  RpcSpec<AcpTurn>,
  | "command"
  | "encoded"
  | "ready"
  | "opened"
  | "closing"
  | "init"
  | "prompt"
  | "steer"
  | "abort"
  | "peer"
  | "reduce"
  | "session"
  | "settled"
  | "finish"
  | "recover"
>;

export type AcpLaunch = (thread: ThreadContext) => RpcCommand;

/** ACP caps a key at 255 characters; the agent's session id is its own, so a long one is hashed. */
export const turnKey = (session: string, turn: string): string => {
  const key = `${session}:${turn}`;
  if (key.length <= 255) return key;
  return `${new Bun.CryptoHasher("sha256").update(session).digest("hex")}:${turn}`;
};

export const acpWire = (version: AcpVersion, block: AcpBlock, launch: AcpLaunch): Wire => {
  // One child serves one thread, and its session is known from \`opened\` until the child is
  // gone: the turn, the steer and the answers to the agent's requests read it by its id.
  const sessions = new Map<string, Session>();
  const pending = new Set<string>();
  // The replayer and entity canceller of the child being opened: its peer is made before `opened` runs.
  let replaying: Replayer | undefined;
  let entities: EntityCanceller | undefined;
  // How the child being opened says an event: its peer's, made before `opened` runs.
  let telling: ((event: HarnessEvent) => void) | undefined;
  const tracked =
    (ask: Ask): Ask =>
    async (make) => {
      let mine: string | undefined;
      try {
        return await ask((id) => {
          mine = id;
          pending.add(id);
          return make(id);
        });
      } finally {
        if (mine !== undefined) pending.delete(mine);
      }
    };
  return {
    command: launch,
    // Bytes the agent sends in base64 are masked before its frames are stored (encoded.ts).
    encoded: acpEncoded,
    ready: (id, thread) => ({
      probe: request(
        id,
        "initialize",
        initializeParams(
          version,
          servedClient(block, thread.preset, version),
          thread.client?.capabilities,
        ),
      ),
      read: (frame) => {
        if (!isReplyTo(frame, id)) return false;
        const failed = errorOf(frame);
        return failed === undefined ? true : `initialize failed: ${failed.message}`;
      },
    }),
    opened: async (ask, thread, _notify, _peer, ready) => {
      const initialized = readInitialize(isRecord(ready["result"]) ? ready["result"] : {});
      const problem = versionProblem(version, initialized);
      if (problem !== undefined) throw new StartRefused("acp_version_changed", problem);
      const replayed =
        thread.adopt === true ? replaying?.start(thread.session?.id ?? "") : undefined;
      const session = await openSession(
        tracked(ask),
        thread,
        initialized,
        block.presets?.[thread.preset],
        version,
      );
      replayed?.();
      // A caller's rename reaches an agent that keeps titles when the next child opens the
      // session, once: the `info` it is said in is what tells later runners it was sent.
      if (session.granted["rename"] === true && thread.title !== undefined) {
        await call(tracked(ask), "session/set_title", {
          sessionId: session.id,
          title: thread.title,
        });
        telling?.({ type: "vocabulary", event: { kind: "info", title: thread.title } });
      }
      sessions.set(session.id, session);
      return { id: session.id };
    },
    closing: async (ask, notify, ref) => {
      await closeSession(ask, notify, ref === undefined ? undefined : sessions.get(ref.id), [
        ...pending,
      ]);
    },
    init: (turn, id, ref) => {
      const session = ref === undefined ? undefined : sessions.get(ref.id);
      return {
        id,
        version,
        fold: newFold(turn.turn_id, session?.modes, session?.options),
        text: "",
        ...(session === undefined ? {} : { session }),
        ...extensionsOf(turn.content),
        ...(session?.cost.usd === undefined ? {} : { costFrom: session.cost.usd }),
      };
    },
    // Blocks were checked against the thread's capabilities when they were sent, and are checked
    // again against what this child's agent granted, before anything is sent. v2 carries the
    // turn's idempotency key, so a prompt resent after a lost reply runs once.
    prompt: (turn, id, ref) => {
      const session = ref === undefined ? undefined : sessions.get(ref.id);
      const lapsed = session === undefined ? undefined : ungranted(turn.content, session.granted);
      if (lapsed !== undefined)
        throw new StartRefused(
          "unsupported",
          `the agent no longer advertises ${lapsed} blocks, which this turn carries`,
        );
      return {
        send: request(id, "session/prompt", {
          sessionId: ref?.id ?? "",
          prompt: promptBlocks(turn),
          ...(version === "v2" ? { idempotencyKey: turnKey(ref?.id ?? "", turn.turn_id) } : {}),
        }),
      };
    },
    steer: (message, state) =>
      version === "v2" && state.session !== undefined
        ? {
            send: request(message.id, "session/prompt", {
              sessionId: state.session.id,
              prompt: promptBlocks(message),
            }),
            ack: (frame) => {
              if (!isReplyTo(frame, message.id)) return undefined;
              return errorOf(frame) === undefined ? "applied" : "not_applied";
            },
          }
        : state.session?.steering === true
          ? {
              send: request(message.id, "_session/steering", {
                sessionId: state.session.id,
                prompt: promptBlocks(message),
                idleBehavior: "promptRequired",
              }),
              ack: (frame) => {
                if (!isReplyTo(frame, message.id)) return undefined;
                return errorOf(frame) === undefined ? "applied" : "not_applied";
              },
            }
          : undefined,
    abort: (_id, ref) => {
      const frame = cancelSession(ref?.id);
      if (frame !== undefined) entities?.cancelActiveChildren();
      return frame;
    },
    // A recorded turn is asked of the session the new child opened, on v2 only: v1's
    // session/status says whether the agent holds the session, not whether its turn ended.
    ...(version === "v2"
      ? {
          recover: (turn: TurnInput, recorded: Recorded, ask: Ask) =>
            recoverTurn(turn, recorded, ask, [...sessions.values()].at(-1), telling),
        }
      : {}),
    // The client side the host serves for the child's life: the agent's requests (peer.ts), one
    // entity's cancel, and an adopted session's replay, each reading the child's frames.
    peer: (io) => {
      const children: Children = new Map();
      const answers = acpPeer(block, version, children)(io);
      const canceller = entityCanceller(io, version);
      const replay = replayer(io.tell, version);
      entities = canceller;
      replaying = replay;
      telling = io.tell;
      void canceller.serve(io.controls).catch((error: unknown) => {
        io.tell({ type: "notice", text: `an entity cancel was not answered: ${String(error)}` });
      });
      return {
        serve: (frame) => {
          canceller.observe(frame);
          replay.observe(frame);
          const said = childEvent(children, frame, version);
          if (said !== undefined) io.tell(said);
          return answers.serve(frame);
        },
        close: () => answers.close(),
      };
    },
    // The session's options reach the log with the first frame of its first turn.
    reduce: (state, frame) => {
      const [next, events] = reduceTurn(state, frame);
      const session = state.session;
      if (session === undefined || session.told.done) return [next, events];
      session.told.done = true;
      // A value the agent refused is a notice, and the config event holds what it took.
      const notices = session.refused.map((each) =>
        vocabulary({
          kind: "notice",
          severity: "warning",
          title: `The agent refused config ${each.config_id} = ${JSON.stringify(each.value)}`,
          description: each.said,
        }),
      );
      const config =
        session.options.current.length === 0
          ? []
          : [vocabulary({ kind: "config", options: session.options.current })];
      return [next, [...notices, ...config, ...events]];
    },
    session: () => undefined,
    settled: settledTurn,
    finish: finishTurn,
  };
};

export type { Identity };
