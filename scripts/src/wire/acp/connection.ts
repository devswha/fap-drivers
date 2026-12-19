import { asText, isRecord, type Json } from "../../core/disk/files.ts";
import type { Frame } from "../../driver-kit/specs.ts";
import {
  ACP_ERRORS,
  AcpError,
  cancelRequest,
  errorOf,
  errorReply,
  notification,
  reply,
  RpcRefusal,
} from "./jsonrpc.ts";

// A JSON-RPC peer that both serves and asks, as the ACP agent face is: it answers what the other
// side requests, each under an AbortSignal that `$/cancel_request` or the end of input fires, and
// it sends requests of its own, withdrawn with `$/cancel_request` when their signal fires. Its own
// request ids are numbers counted from 1, so they never collide with one it is answering.

/** Answers one request; a thrown RpcRefusal is answered with its code, anything else -32603. */
export type Served = (method: string, params: Json, signal: AbortSignal) => Promise<Json>;

export type Connection = {
  /** Sends a request and answers its result, or throws the peer's error as an AcpError. */
  readonly request: (method: string, params: Json, signal?: AbortSignal) => Promise<Json>;
  readonly notify: (method: string, params: Json) => void;
  /** Settles once the input ends, after every pending request is refused and every served one aborted. */
  readonly closed: Promise<void>;
};

type Peer = {
  readonly frames: AsyncIterable<Frame>;
  readonly write: (frame: Frame) => void;
  readonly serve: Served;
  readonly notified: (method: string, params: Json) => void;
  /** Ends the connection as the end of its input would, e.g. on a stop signal. */
  readonly stop?: AbortSignal;
};

type Pending = {
  readonly resolve: (result: Json) => void;
  readonly reject: (error: Error) => void;
};

const CANCELLED = "The request was cancelled.";

const paramsOf = (frame: Frame): Json => (isRecord(frame["params"]) ? frame["params"] : {});

export const openConnection = ({ frames, write, serve, notified, stop }: Peer): Connection => {
  const pending = new Map<number, Pending>();
  const serving = new Map<unknown, AbortController>();
  const answering = new Set<Promise<void>>();
  let counted = 0;

  const answer = async (id: unknown, method: string, params: Json): Promise<void> => {
    const controller = new AbortController();
    serving.set(id, controller);
    try {
      const result = await serve(method, params, controller.signal);
      write(
        controller.signal.aborted
          ? errorReply(id, ACP_ERRORS.request_cancelled, CANCELLED)
          : reply(id, result),
      );
    } catch (error) {
      if (controller.signal.aborted) write(errorReply(id, ACP_ERRORS.request_cancelled, CANCELLED));
      else if (error instanceof RpcRefusal)
        write(errorReply(id, error.code, error.message, error.data));
      else
        write(
          errorReply(
            id,
            ACP_ERRORS.internal_error,
            error instanceof Error ? error.message : String(error),
          ),
        );
    } finally {
      serving.delete(id);
    }
  };

  const settle = (frame: Frame): void => {
    const id = frame["id"];
    const waiting = typeof id === "number" ? pending.get(id) : undefined;
    if (typeof id !== "number" || waiting === undefined) return;
    pending.delete(id);
    const failed = errorOf(frame);
    if (failed === undefined) waiting.resolve(isRecord(frame["result"]) ? frame["result"] : {});
    else waiting.reject(new AcpError(String(id), failed.code, failed.message));
  };

  const take = (frame: Frame): void => {
    const method = asText(frame["method"]);
    if (method === undefined && frame["method"] !== undefined) {
      if (frame["id"] !== undefined)
        write(errorReply(frame["id"], ACP_ERRORS.invalid_request, "method must be a string."));
      return;
    }
    if (method === undefined) {
      settle(frame);
      return;
    }
    if (frame["id"] !== undefined) {
      const answered = answer(frame["id"], method, paramsOf(frame));
      answering.add(answered);
      void answered.finally(() => answering.delete(answered));
      return;
    }
    if (method === "$/cancel_request") serving.get(paramsOf(frame)["requestId"])?.abort();
    else notified(method, paramsOf(frame));
  };

  const stopped = new Promise<"stopped">((resolve) => {
    if (stop?.aborted === true) resolve("stopped");
    stop?.addEventListener("abort", () => resolve("stopped"), { once: true });
  });

  // The connection is closed only once every request it was serving has answered, so whoever
  // waits on it sees what those requests started.
  const closed = (async () => {
    const reading = frames[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = await Promise.race([reading.next(), stopped]);
        if (next === "stopped" || next.done === true) break;
        take(next.value);
      }
    } finally {
      void reading.return?.();
      for (const controller of serving.values()) controller.abort();
      for (const waiting of pending.values()) waiting.reject(new Error("The connection closed."));
      pending.clear();
      await Promise.allSettled([...answering]);
    }
  })();

  const request = (method: string, params: Json, signal?: AbortSignal): Promise<Json> => {
    const id = (counted += 1);
    const { promise, resolve, reject } = Promise.withResolvers<Json>();
    const withdraw = (): void => {
      if (!pending.delete(id)) return;
      write(cancelRequest(id));
      reject(new AcpError(method, ACP_ERRORS.request_cancelled, CANCELLED));
    };
    pending.set(id, {
      resolve: (result) => {
        signal?.removeEventListener("abort", withdraw);
        resolve(result);
      },
      reject: (error) => {
        signal?.removeEventListener("abort", withdraw);
        reject(error);
      },
    });
    signal?.addEventListener("abort", withdraw);
    write({ jsonrpc: "2.0", id, method, params });
    return promise;
  };

  return { request, notify: (method, params) => write(notification(method, params)), closed };
};
