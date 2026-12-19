import type { Harness } from "../../sdk.ts";
import type { FaceClient } from "../../src/faces/acp/calls.ts";
import { isRecord, type Json } from "../../src/core/disk/files.ts";
import type { Frame } from "../../src/driver-kit/specs.ts";
import { serveFace, type FaceOptions } from "../../src/faces/acp/serve.ts";
import { openConnection, type Connection } from "../../src/wire/acp/connection.ts";

// An editor in front of the agent face, in this process: two queues stand for the face's stdin
// and stdout. `updates` is every `session/update` the face sent, `asked` every request it made of
// the editor, answered by `answer` (by default each is refused, as an editor that serves nothing).

type Queue = { readonly push: (frame: Frame) => void; readonly end: () => void } & {
  readonly frames: AsyncIterable<Frame>;
};

const queue = (): Queue => {
  const held: Frame[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  async function* frames(): AsyncGenerator<Frame> {
    for (;;) {
      const frame = held.shift();
      if (frame !== undefined) yield frame;
      else if (ended) return;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  return {
    frames: frames(),
    push: (frame) => {
      held.push(frame);
      wake?.();
    },
    end: () => {
      ended = true;
      wake?.();
    },
  };
};

export type Asked = { readonly method: string; readonly params: Json };
export type Answer = (asked: Asked, signal: AbortSignal) => Promise<Json>;

export type Editor = {
  readonly connection: Connection;
  readonly updates: Json[];
  readonly asked: Asked[];
  /** How the editor answers what the face asks of it; replaceable mid-test. */
  answer: Answer;
  /** Resolves once an update satisfying `wanted` has arrived, the ones before it included. */
  readonly until: (wanted: (update: Json) => boolean) => Promise<Json>;
  /** The editor disconnects; resolves once the face has finished. */
  readonly disconnect: () => Promise<void>;
};

export const openEditor = (client: Harness | FaceClient, options: FaceOptions): Editor => {
  const toFace = queue();
  const toEditor = queue();
  const done = serveFace(client, options, { frames: toFace.frames, write: toEditor.push });
  const updates: Json[] = [];
  const watchers: { wanted: (update: Json) => boolean; found: (update: Json) => void }[] = [];
  const editor: Editor = {
    connection: openConnection({
      frames: toEditor.frames,
      write: toFace.push,
      serve: (method, params, signal) => {
        const asked = { method, params };
        editor.asked.push(asked);
        return editor.answer(asked, signal);
      },
      notified: (method, params) => {
        if (method !== "session/update") return;
        const update = isRecord(params["update"]) ? params["update"] : {};
        updates.push(params);
        for (const watcher of watchers.filter((each) => each.wanted(update))) {
          watchers.splice(watchers.indexOf(watcher), 1);
          watcher.found(update);
        }
      },
    }),
    updates,
    asked: [],
    answer: () => Promise.reject(new Error("this editor serves nothing")),
    until: (wanted) => {
      const seen = updates.map((params) => params["update"]).find((u) => isRecord(u) && wanted(u));
      if (isRecord(seen)) return Promise.resolve(seen);
      return new Promise((found) => watchers.push({ wanted, found }));
    },
    disconnect: async () => {
      toFace.end();
      await done;
      toEditor.end();
    },
  };
  return editor;
};

export const updatesOf = (editor: Editor, session: string): Json[] =>
  editor.updates
    .filter((params) => params["sessionId"] === session)
    .map((params) => (isRecord(params["update"]) ? params["update"] : {}));
