import { asText, isRecord, type Json } from "../../core/disk/files.ts";
import type { Resolved } from "../../core/requests/requests.ts";
import { decide } from "../../driver-kit/approvals.ts";
import type { Preset } from "../../driver-kit/capabilities.ts";
import type { AcpBlock } from "../../driver-kit/fap-spec.ts";
import { AUTH_STATUS_UPDATE, authUpdate } from "./auth.ts";
import type { AcpVersion } from "./capabilities.ts";
import type { Frame, Peer, PeerIo } from "../../driver-kit/specs.ts";
import { askElicitation, completedByAgent, ELICIT, ELICIT_DONE } from "./elicitation.ts";
import type { StepHook } from "./open-within.ts";
import { READ, readTextFile, WRITE, writeTextFile } from "./fs.ts";
import { ACP_ERRORS, errorReply, isAgentRequest, reply } from "./jsonrpc.ts";
import { askPermission, PERMISSION } from "./permission.ts";
import { childOf, type Children } from "./children.ts";
import { rootSetOf } from "./roots.ts";
import type { Served } from "./served.ts";
import { openTerminals, TERMINAL, type Terminals } from "./terminal.ts";

// The host as the agent's ACP client: one peer per agent process. It declares a served
// capability exactly when the approval table would allow the act, so the agent never asks for
// something it is then silently refused, and it answers only what it declared. A request the agent
// withdraws with $/cancel_request is answered -32800.

/**
 * What the host serves the agent under `preset`, as `version` writes it: v1 declares files and
 * terminals as booleans, and v2 has no client file or terminal methods and marks sign-in by object.
 */
export const servedClient = (block: AcpBlock, preset: Preset, version: AcpVersion): Json => {
  if (version === "v2") return { elicitation: { form: {}, url: {} }, auth: { terminal: {} } };
  const read = block.fs !== false;
  const write = decide(preset, "file_change") === "allow";
  return {
    ...(read || write
      ? {
          fs: {
            ...(read ? { readTextFile: true } : {}),
            ...(write ? { writeTextFile: true } : {}),
          },
        }
      : {}),
    ...(decide(preset, "command") === "allow" ? { terminal: true } : {}),
    elicitation: { form: {}, url: {} },
    auth: { terminal: true },
  };
};

type Handler = (params: Json, cancelled: AbortSignal) => Promise<Served>;

const answered = (result: Json): Served => ({ result });

const byAgent = (cancelled: AbortSignal): Promise<Resolved> =>
  new Promise((resolve) => {
    cancelled.addEventListener(
      "abort",
      () => resolve({ outcome: "cancelled", by: { actor: "agent" } }),
      { once: true },
    );
  });

export const acpPeer =
  (block: AcpBlock, version: AcpVersion, children: Children = new Map(), beforeOpen?: StepHook) =>
  (io: PeerIo): Peer => {
    // A request on an announced child's session is the child's: never moved to the parent (ACP).
    const asking = (params: Json): PeerIo => {
      const subagent = childOf(children, params);
      return subagent === undefined
        ? io
        : { ...io, raise: (ask) => io.raise({ ...ask, subagent }) };
    };
    const served = servedClient(block, io.thread.preset, version);
    const fs = isRecord(served["fs"]) ? served["fs"] : {};
    const roots = rootSetOf(io.thread.cwd, io.thread.add_dirs);
    let terminals: Promise<Terminals> | undefined;
    const terminal = (): Promise<Terminals> => {
      terminals ??= roots.then((set) =>
        openTerminals({
          roots: set,
          cwd: set[0] ?? io.thread.cwd,
          env: Object.fromEntries(
            Object.entries(io.thread.env).flatMap(([name, value]) =>
              value === undefined ? [] : [[name, value]],
            ),
          ),
          hide: io.thread.hide,
          tell: (event) => io.tell({ type: "vocabulary", event }),
          ...(beforeOpen === undefined ? {} : { beforeOpen }),
        }),
      );
      return terminals;
    };
    const completions = new Map<string, () => void>();
    const elicit: Handler = async (params, cancelled) => {
      const id = asText(params["elicitationId"]);
      const completed = new Promise<Resolved>((resolve) => {
        if (id !== undefined) completions.set(id, () => resolve(completedByAgent));
      });
      try {
        return answered(
          await askElicitation(
            asking(params),
            params,
            Promise.race([byAgent(cancelled), completed]),
          ),
        );
      } finally {
        if (id !== undefined) completions.delete(id);
      }
    };
    const handlers: Readonly<Record<string, Handler>> = {
      [PERMISSION]: async (params, cancelled) =>
        answered(await askPermission(asking(params), params, byAgent(cancelled))),
      [ELICIT]: elicit,
      ...(fs["readTextFile"] === true
        ? {
            [READ]: async (params) =>
              readTextFile(
                await roots,
                params,
                beforeOpen === undefined ? undefined : { beforeOpen },
              ),
          }
        : {}),
      ...(fs["writeTextFile"] === true
        ? {
            [WRITE]: async (params) =>
              writeTextFile(
                await roots,
                params,
                io.thread.preset,
                beforeOpen === undefined ? undefined : { beforeOpen },
              ),
          }
        : {}),
      ...(served["terminal"] === true
        ? {
            [TERMINAL.create]: async (params) => (await terminal()).create(params),
            [TERMINAL.output]: async (params) => (await terminal()).output(params),
            [TERMINAL.wait]: async (params, cancelled) =>
              (await terminal()).wait(params, cancelled),
            [TERMINAL.kill]: async (params) => (await terminal()).kill(params),
            [TERMINAL.release]: async (params) => (await terminal()).release(params),
          }
        : {}),
    };
    const inFlight = new Map<unknown, AbortController>();

    // A notification the agent sends the host: a withdrawn request, a URL elicitation done, or its
    // sign-in state changed. Nothing keeps the state (harnesses({ account: true }) asks the agent
    // each time), so only a sign-out is said, as a notice naming the way back.
    const heard = (method: string, params: Json): void => {
      if (method === "$/cancel_request") inFlight.get(params["requestId"])?.abort();
      if (method === ELICIT_DONE) completions.get(asText(params["elicitationId"]) ?? "")?.();
      if (method === AUTH_STATUS_UPDATE) {
        const said = authUpdate(params);
        if (said !== undefined) io.tell(said);
      }
    };

    const serve = (frame: Frame): Promise<Frame> | undefined => {
      const method = asText(frame["method"]);
      const params = isRecord(frame["params"]) ? frame["params"] : {};
      if (method === undefined) return undefined;
      if (!isAgentRequest(frame)) {
        heard(method, params);
        return undefined;
      }
      const id = frame["id"];
      const handler = handlers[method];
      if (handler === undefined) {
        io.tell({ type: "notice", text: `answered ${method}: not served` });
        return Promise.resolve(
          errorReply(id, ACP_ERRORS.method_not_found, `${method} is not served`),
        );
      }
      const cancelled = new AbortController();
      inFlight.set(id, cancelled);
      return handler(params, cancelled.signal)
        .then((answer): Frame => {
          if (cancelled.signal.aborted)
            return errorReply(id, ACP_ERRORS.request_cancelled, `${method} was cancelled`);
          if ("result" in answer) return reply(id, answer.result);
          io.tell({ type: "notice", text: answer.notice });
          return errorReply(id, answer.error.code, answer.error.message);
        })
        .finally(() => inFlight.delete(id));
    };

    return {
      serve,
      close: async () => {
        await (await terminals)?.close();
      },
    };
  };
