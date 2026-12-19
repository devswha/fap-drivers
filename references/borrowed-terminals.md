# Give a thread work in an existing local terminal

A terminal application can let a thread use the exact conversation its user
selected. The application keeps the process, permission dialogs and input path.
The thread records its own messages, events and answers, starting at the grant.
The existing transcript stays with the harness.

The entry point is `scripts/borrow.ts`. This opt-in uses the local SDK and
the built-in interactive harnesses (`agy`, `claude` and `codex`). The host
must allow operations and the full-access ceiling because the native program
keeps its own settings. The SDK sends no approval keys. A CLI caller, a
remote peer or a second SDK client cannot acquire the grant by naming a pane
or reading a thread reference.

## Owner contract

Reserve the user's selected conversation in the application's input controller
and drain all other automated input first. Require an explicit choice and only
enable borrowing if the application can exclude competing writers. The FAP
host reserves the core and address in its own state folder. Other state
folders and independent HC clients still need the application to coordinate.

Implement `TerminalOwner` in the application.

- `inspect()` returns a fresh `Selection` with the HC `core_id`, live HC
  terminal record, verified harness and a stable native conversation identifier.
  Return `undefined` if permission or identity is uncertain. Reading a thread
  may call this method. It must be passive, bounded and independent of the FAP
  thread being read. A terminal address, process name or screen match alone
  cannot identify the native conversation.
- `dispatch(request)` is the only integration point that may type. At the
  actual write, check the user's permission, the pinned terminal and
  conversation, readiness and `request.signal` again. Use the app's existing
  guarded handoff. Return the answer belonging to this turn. Throw if
  dispatch or its outcome is uncertain. Never return earlier screen history.
  On abort, withdraw unsent input and wait for any in-flight write to settle
  before returning. Do not send interrupt keys or answer a native dialog.
  A pending dispatch holds up release. The controller must honor cancellation.

## Example

Use the same SDK client for the grant and all sends. This function expects
the caller to keep the input reservation through release, including on errors.

```ts
import { borrowTerminal, type Selection, type TerminalOwner } from "./borrow.ts";
import type { Harness } from "./sdk.ts";

async function review(fap: Harness, selected: Selection, owner: TerminalOwner) {
  const grant = await borrowTerminal(fap, {
    selected, owner, permission_preset: "full-access", requests: "wait",
  });
  const thread = grant.thread;
  try {
    const sent = await fap.here.thread_send({
      thread, message: "Review the latest diff.", idempotency_key: crypto.randomUUID(),
    });
    if (sent.kind === "error") throw new Error(sent.error.message);
    return await fap.here.thread_read({ thread, wait_ms: 30_000 });
  } finally {
    const end = await grant.release();
    if (end.kind === "error" || !end.closed) throw new Error("Check the handoff in Terminal.");
  }
}
```

The example ends its grant after one bounded read. A wait timeout does not
establish completion. For a longer assignment keep the grant, wait on the
original receipt and show the terminal for native questions. Keep the same
idempotency key on an identical retry. Inspect the original terminal after
an uncertain delivery.

## Takeover and recovery

- A successful grant creates a promptless `terminal-borrowed` record through
  the normal local create checks. This surface cannot be selected at ordinary
  create. The host uses its existing queue, runner lock and turn journal in
  the owner's process. It never executes the selected agent binary.
- A fresh local `thread_read` can return a `terminal_ref` with ownership
  `borrowed`. The instance ID belongs to this grant. An HC observer verifies
  the private binding before and after attach. Revocation detaches the
  observer. The app never needs to write FAP labels onto a user's terminal.
- On takeover, call `await grant.release()`. It revokes future sends, signals
  the owner to stop, drains its dispatch and closes the FAP thread. Wait for
  a confirmed close before returning control. Force close leaves the native
  terminal running. Already delivered work may still be running too.
- Loss of the owner or a changed conversation invalidates the grant.
  Call `release()` before shutting down the SDK. After process loss use
  `thread_close` on the stale record to retire its reservation, check the
  terminal and ask for a fresh selection. Restarting a client cannot revive
  an old input grant.
