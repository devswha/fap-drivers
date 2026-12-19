# Watch a terminal on the local herdr-core

A terminal application can open a thread's live PTY alongside its FAP transcript.
The transcript records the turn. The PTY shows the program as it runs, including
native questions. Closing a viewer leaves the terminal and thread running.

Import `scripts/hc.ts` from a **trusted local process** with permission to use the
core socket. This client has the authority of that socket, including the ability
to send input and start programs. FAP access ceilings apply to FAP operations.
Keep this handle private and check the user's access before opening a stream.
Never proxy arbitrary `call` requests from a browser, model or remote peer.

## Watch a FAP worker

Use the same host and core as the thread. Given a local FAP client, an authorized
thread ID and a terminal renderer, read the thread again when opening its view.
The first receipt may predate terminal startup.

```ts
import { connectHc, existingHcSocket } from "./hc.ts";
import { connect } from "./sdk.ts";

const socket = existingHcSocket(process.env);
if (!socket) throw new Error("No local core");
const hc = await connectHc(socket);
const fap = connect();
try {
  const read = await fap.here.thread_read({ thread: threadId });
  if (read.kind === "ok" && read.thread.terminal_ref) {
    const view = await hc.observeThread(read.thread);
    try {
      for await (const frame of view.frames) {
        if (frame.kind === "resize") renderer.resize(frame.cols, frame.rows);
        else await renderer.write(frame.bytes);
      }
    } finally {
      await view.close();
    }
  }
} finally {
  hc.close();
  await fap.close();
}
```

`observeThread` requires a full thread ID, an HC reference and a verified match
on that core. Owned terminals use the `fap.thread` and `fap.instance` labels.
[Borrowed terminals](borrowed-terminals.md) use the local owner's live grant. It checks the identity again in
the attach reply before exposing any bytes. It requires observer resize support.
If the reference is missing, stale or unsupported, keep the transcript open.
A thread reference exposes no input or handoff method.

## Use the connection

`connectHc(socketPath, { timeoutMs, signal })` negotiates generation 1 framed mode
on an existing socket. It starts no program. The signal ends the whole connection.
Inspect `hc.hello.methods` and `hc.hello.features` for the running core's capabilities.

- `hc.call("terminal.list", {})` and `hc.call("terminal.get", { terminal: "t7" })`
  share the connection with live streams. The optional third argument sets a
  deadline in milliseconds. Allow enough time for the core's own wait in seconds.
- `hc.subscribe({ terminal: "t7" })` gives a snapshot followed by an async
  `events` iterator. Apply the snapshot first. Handle `event`, `heartbeat` and
  `missed` notifications in order. On `missed`, replace the snapshot and ignore
  events up to its sequence number.
- `hc.attach({ terminal: "t7", cols: 80, rows: 24 })` opens an observer by default.
  Request `resize_notifications: true` to require the actual grid before the paint.
  The frame iterator preserves resize order and raw PTY bytes. It returns credit
  as the reader advances. Each stream has one reader.
- An explicitly authorized `observe: false` attachment can `write`, `resize`,
  `focus` and send display `facts`. Use `answer` for terminal-generated replies.
  It sends automatic input only when the hello and attach both confirm support.
- Breaking a read loop detaches its channel. Call `await view.close()` to detach
  explicitly, including when a reader was never started. The `closed` promise
  resolves with the close reason or null. Use `hc.close()` to stop the session.

For a terminal the application controls, use
`await view.handoff({ observe: false, confirm })` to replace a view.
First pause and drain other senders. The old handle stops accepting input
immediately. After HC acknowledges detach, `confirm(current)` must verify the
user's permission and the selected native conversation. The replacement checks
the same terminal instance again. A refusal leaves the old view detached.
This only coordinates the local attachment. Other clients and the agent runner
remain independent. It neither adopts a terminal into a FAP thread nor stops
a running turn.

The default deadline is 10 seconds for hello, calls and detach acknowledgments.
A timed-out stream open or detach closes the connection to release any unknown
channel. A lost response leaves the outcome of a write unknown. The client never
reconnects or repeats a write on its own.

## Regenerate the types and result checks

From `scripts/`, with a trusted herdr-core 0.1.23 and Bun 1.5 installed, run

```sh
hc schema | bun tools/generate-hc.ts > src/core/fleet/hc-types.ts
bun fmt --no-script src/core/fleet/hc-types.ts
git diff -- src/core/fleet/hc-types.ts
```

The generator uses the selected methods in the
[OpenRPC document](https://github.com/herdrdev/herdr-core/blob/d21484342a1431b018f41e753b328ad049983649/schema/hc.openrpc.json).
The [wire description](https://github.com/herdrdev/herdr-core/blob/d21484342a1431b018f41e753b328ad049983649/schema/README.md)
covers streaming and flow control. Tests use a private socket and require no running core.
