# Being woken

A child's turn can run for seconds or for an hour. Never wait on it in a loop: arm a monitor and keep working. Every form below reads the thread's files (`events.ndjson`, the turn folders and the runner lock), so it works whatever process started the thread.

## The receipt's watch command

Every create with a `prompt` and every `thread_send` answers with a receipt holding `watch_command`. On this machine it reads:

```sh
OMO_HARNESS_STATE='<state dir>' bun '<skill>/scripts/cli.ts' watch <thread id> --from <turn id>
```

Arm it for every turn:

```js
await tool.monitor({
  description: "claude api-client turn",
  command: receipt.watch_command,
  filter: "^(turn_ended|idle)",
})
```

The `description` field is required by the monitor tool. `--from <turn>` makes the watch print that turn and every later one from their start, so a watch armed after the turn ended still prints its `turn_ended` and exits. Without `--follow` it exits after `idle`, once no runner holds the thread.

## Line formats

`watch` prints one line per event, starting with the kind and the turn id. Text is folded to one line and cut at 200 characters, with `[cut N chars]` appended.

```text
turn_started t0001 <model>
tool t0001 <tool name>
assistant t0001 <answer text>
steered t0001 <steer id>
turn_ended t0001 <status> <response, or the error when there is one>
idle
```

`<status>` is `success`, `error`, `canceled`, `interrupted` or `lost`. A `turn_ended` line is enough to know the turn is over; read the thread for the full response, the structured output and the usage.

## The JSON stream

`cli.ts events <thread> [--from-seq <n>] [--from-turn <turn>] [--replay] [--until-idle] [--vocabulary 2] [--cursor]` prints each event whole, one JSON object per line, with `seq`, `turn_id`, `at` and the kind's fields (`references/sdk.md` section 7). With `--cursor` it first prints `{"kind":"cursor","seq":n}`, the `seq` the events start after. In code, `harness.events({ thread, until_idle: true, from_turn })` yields the same values:

```js
for await (const event of harness.events({ thread: "api-client", until_idle: true, from_turn: "t0002" })) {
  if (event.kind === "turn_ended") console.log(event.status, event.response)
}
```

Without `replay`, `from_turn` or `from_seq`, a stream shows only turns still open when it was opened. A loop like this one holds the eval cell; prefer the monitor when you have other work.

## Every thread at once

```js
await tool.monitor({
  description: "all harness threads",
  command: `bun ${process.env.HOME}/.agents/skills/omo-harness/scripts/cli.ts watch --all`,
  filter: " turn_ended ",
  persistent: true,
})
```

Each line is `<thread name> <event line>`; a device thread's name is `<device>/<name>`. The watch covers every thread of the state folder, including threads created after it started (shown from their first event), and one subscription per open device thread this machine created. It never prints `idle` and never exits by itself: stop it with `kill_bash` when the work is done. On SIGTERM or SIGINT it ends its device subscriptions before it exits. A device subscription that drops is started again at the next pointer change or rescan, from the `seq` it had reached. The device reports that `seq` before any event, so a turn that both started and ended while the subscription was down is still shown. A subscription this machine could not start or keep (a spawn failing with `EMFILE` or `EAGAIN`) prints `<device>/<name> notice <text>` and is started again the same way; any other error ends the watch. A subscription whose pipe dropped before the device reported that `seq` (`cursor_unknown`, `references/link.md` section 6) prints `<device>/<name> notice subscription dropped before its start was known, events in between may be missing; ...` and is started again the same way.

## Device threads

A device receipt's `watch_command` runs on the caller's machine, with this machine's state folder and skill:

```sh
OMO_HARNESS_STATE='<state dir>' bun '<skill>/scripts/cli.ts' watch '<device>/<thread id>' --from '<turn id>'
```

It follows the thread through the Link (`references/link.md`), so it is the same command whether the device is reached over herdr-core, ssh or a pipe, and it needs no shell of its own on the device. Arm it exactly like a local one. Its lines are the device's events, in the formats above.

A device receipt has `remote_result_path` and `remote_events_path`, which are files on that machine. A path monitor here can never see them.

## The result file

A local receipt's `result_path` is the turn's `result.json`, written once when the turn ends. A path monitor fires only for a file that appears after it is armed, so a turn that ended first never wakes it. Arm it and read at once:

```js
await tool.monitor({ description: "agy hero turn", path: receipt.result_path })
const now = await harness.thread_read({ thread: receipt.thread })
// now.turn.status other than "queued" or "running" means the turn already ended: act on it now
```

## omo threads of your thread tools

An `omo` thread created with `connect({ tools: tool })` has no runner and no event log here. Its create answers `monitor: { type: "rpc", target }`:

```js
await tool.monitor({ description: "omo review turn", type: "rpc", target: made.monitor.target })
```

`events()` refuses such a thread with `unsupported`, and `watch --all` leaves it out.

## Waiting instead

When there is truly nothing else to do, `thread_read({ thread, wait_ms })` waits up to `wait_ms` (at most 600000) for the thread's turns to end and then reads. The answer's `wait.ended` says whether they did. A wait on a device reached over the per-call route is a series of calls of at most 45 s each; on the pipe route it is one call.

While a watch runs, the thread's fleet row counts it in `watched` (`references/fleet.md`); a watch that is stopped, ends or dies stops counting.

## When a watch ends

- Exit after `idle`: the turn is over. Read the thread, verify, and arm a new watch with the next receipt.
- Exit 1 with `not_found: ...` on stderr: the thread is not in that state folder; check the `thread` value and the state folder.
- A device watch that exits 1 with a refusal on stderr, such as `device_unavailable: ...`: the link to the device dropped and could not be resumed. Read the thread with `thread_read`; if it answers `device_unavailable`, the thread is kept and `devices()` shows the machine's state.
- `turn_ended` with `lost`: the runner died and could not recover the turn. Send the message again.
