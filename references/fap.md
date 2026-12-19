# FAP: for agent protocol

FAP is the one interface this skill speaks. A caller uses it to run agents in the background, here or on another machine. An agent uses it to be run. Both sides need only the protocol: a caller needs no knowledge of the agent, and an agent needs no code in this repo.

Contents:
1. The calls (what a caller sees)
2. Calling FAP: from an eval cell, a script, the CLI, another machine
3. Being woken: receipts, monitors, events
4. Attaching an agent: the three paths
5. The agent wire, frame by frame
6. Checking an attachment: the conformance kit
7. Errors
8. Other machines, and what FAP covers

## 1. The calls

Every call answers `{ kind: "ok", ... }` or `{ kind: "error", error: { code, message, next_action?, details? } }`. Nothing throws. These are the same shapes as omo's thread tools, so code written for one reads the other.

| Call | What it does |
|---|---|
| `harnesses()` | The agents this machine can run: `id`, `available`, `binary`, `version`, `capabilities`, `route`; files that failed to load appear under `rejected`, each with a reason |
| `thread_create({ harness, prompt?, name?, cwd?, model?, reasoning?, permission_preset? })` | Starts a thread; with a `prompt` its first turn starts at once |
| `thread_send({ thread, message, delivery? })` | Next turn; `delivery`: `auto`, `follow_up`, `steer` |
| `thread_read({ thread, wait_ms? })` | The thread with its last turn (`status`, `response`, `usage`, `result_path`) |
| `thread_interrupt`, `thread_close`, `thread_rename`, `thread_set_model`, `thread_set_reasoning`, `thread_list` | As in omo's thread tools |
| `events({ thread, replay?, until_idle?, from_seq? })` | Async iterator of a thread's events; ends with `idle` when `until_idle` |
| `devices()`, `device(name)` | The machines; `device(name)` returns the same calls, run on that machine |
| `threadPort()` | The thread port omo's relay helpers (`sendToThreads`, `readThreads`) take |

A thread is named by its id, a unique id prefix, its name, or `<device>/<whole-id>` for one on another machine. Only a bare selector accepts a unique prefix or name; a qualified address requires the entire thread UUID on that device.

## 2. Calling FAP

From a `js` eval cell or any Bun script:

```js
const { connect } = await import(`${process.env.HOME}/.agents/skills/omo-harness/scripts/sdk.ts`)
const harness = connect()
const made = await harness.thread_create({ harness: "agy", prompt: "Reply with exactly: pong" })
if (made.kind === "error") throw new Error(`${made.error.code}: ${made.error.next_action}`)
const read = await harness.thread_read({ thread: made.thread.thread, wait_ms: 120_000 })
```

On another machine, start from the device. Its threads are then addressed as `<device>/<thread>` everywhere:

```js
const far = harness.device("build-box")
const made = await far.thread_create({ harness: "agy", prompt: "Reply with exactly: pong" })
// made.prompt.watch_command follows the turn; made.prompt.remote_result_path holds its result
```

From a shell, `cli.ts call` takes the parameters as JSON on stdin and prints the JSON answer:

```sh
echo '{"harness":"agy","prompt":"Reply with exactly: pong"}' |
  bun ~/.agents/skills/omo-harness/scripts/cli.ts call thread_create --device build-box
```

`connect({ env, home })` runs against another environment: `OMO_HARNESS_DRIVERS` adds spec and driver folders, and `OMO_HARNESS_STATE` moves the state folder (default `~/.local/state/omo-harness`, created on first use; each thread is `threads/<id>/` with `events.ndjson` and `turns/<turn>/result.json`).

`omo` is the account relay: inside an omo session, pass the session's thread tools with `connect({ tools: tool })` and `omo` threads ride those tools. Outside one, they go through the omo CLI.

## 3. Being woken

Never poll. Every create and send answers with a receipt:

- `watch_command`: arm it as a monitor (`tool.monitor({ command: receipt.watch_command, filter: "turn_ended|idle" })`). It prints one line per event and exits at `idle`. It also works when armed late, after the turn has ended.
- `result_path` (here) or `remote_result_path` (on a device): the turn's `result.json`, written once.
- `bun cli.ts watch --all`: one monitor for every thread of this machine and every device thread it created.
- `events()`: the same stream in code, with `replay` and `until_idle`.

## 4. Attaching an agent

An agent is a file in `~/.config/omo-harness/drivers/` (or in a folder named by `OMO_HARNESS_DRIVERS`). It shows up in `harnesses()` on that machine. A file that fails to load shows up under `rejected`, with the field at fault.

**a. The agent speaks FAP itself.** Write the wire in section 5 on the agent's stdin and stdout, then add a spec:

```json
{ "fap": 1, "id": "my-agent", "label": "My agent", "wire": "fap",
  "command": ["my-agent", "--fap"], "steer": true, "resume": true, "usage": "tokens" }
```

**b. The agent only has a terminal UI.** herdr-core runs it, and the bundled bridge (`scripts/src/bridges/hc-terminal.ts`) speaks FAP for it. A message goes in with `hc send --wait`. The turn ends when herdr-core sees the agent stop working. The answer is the screen text after the echo of the message. An answer longer than the 400-line read is read again with twice the lines, up to 25,600, until the screen from before the turn lines up in it, so it comes back whole. The terminal is named `fap-` and the last 27 characters of the thread id, because a herdr-core name holds at most 32 (thread `01a227d1-86a9-74fa-bb85-65d3b4ee1ed6` runs in `fap-86a9-74fa-bb85-65d3b4ee1ed6`). It outlives each runner, so the conversation continues across turns. A runner that dies mid-turn can leave the agent working there; the next runner interrupts it and waits (about two minutes at most) for herdr-core to report it idle before it takes a message, and refuses the turn with `hc attach <terminal>` if it is still working. `thread_close` ends the terminal.

The bridge checks the terminal when a runner starts, not at `thread_create`. So a refusal never fails the create: the thread exists, and its turn ends `error` with the reason in `turn.error`, after `the harness exited with code 1 before it was ready:`.

```json
{ "fap": 1, "id": "agy-tui", "label": "agy's terminal UI", "wire": "terminal", "command": ["agy"] }
```

Two limits:
- The agent must be one herdr-core reports a status for. `hc get <terminal> --json` shows `status.state` as `working`, `idle` or `done`. If there is still no status two minutes after the agent starts (`status` is `null`, as for `cat`), the turn is refused with `herdr-core reports no status for <command>`, since it could never end.
- A first-run setup or a folder-trust question has to be answered once, by hand, in that folder. Until then each turn is refused with the question's text and `hc attach <terminal>`.

A terminal agent gets no preset and no reasoning level, and the bridge cannot answer a dialog, so its only preset is `full-access` and it offers no reasoning level.

**c. Full control in TypeScript.** A `<id>.ts` file exports `driver(kit)` built with `kit.rpcDriver` (one process per runner) or `kit.printDriver` (one process per turn). The built-in drivers in `scripts/src/drivers/` are the examples, and `references/attach-a-harness.md` walks through one.

Unset fields take these defaults: model `default` (FAP passes the model on as `FAP_MODEL` and checks nothing), on `wire: "fap"` every preset and reasoning level is accepted and handed over in the environment (`wire: "terminal"` offers only `full-access`, as above), and structured output is `prompted` (a caller's JSON schema goes into the message; the agent's last JSON block in its answer is the result). A thread with no `name` is named `<id>-<last 8 of the thread id>`. `preset` defaults to `full-access`.

In `harnesses()` a spec's `binary` and `version` are the agent's own (`<agent> --version`, or none when the agent cannot answer it on its own), never the interpreter or the terminal bridge, and `bins["<id>"]` replaces that agent.

Spec fields: `fap` (1), `id` (2-32 of a-z 0-9 -, starting with a letter), `label`, `wire` (`fap` or `terminal`), `command` (argv; a bare first word is looked up on PATH; when the first word is an interpreter such as `bun`, `node`, `python3` or `sh` and the second is a path, that script is the agent), and the optional `default_model`, `steer`, `resume`, `usage` (`tokens`, `tokens+cost`, `none`) and `env`.

## 5. The agent wire

Lifecycle: one agent process serves one thread for as long as turns keep coming. It is started for the first turn and gets `hello` before every other frame. When no turn is queued it is stopped (stdin closes), and the next turn starts a new process. To continue the conversation in that new process, send a `session` frame during a turn: the next process gets its `id` and `file` back as `FAP_SESSION` and `FAP_SESSION_FILE`, and storing the conversation under that id is the agent's job. An agent that never sends `session` starts fresh after each restart.

The first message of a conversation carries a context paragraph from the caller in front of the caller's text: which thread started the agent, and where to look when the brief leaves something out. "First" means a turn whose process had no session to resume, so an agent that never sends `session` gets the paragraph again after each restart. It is ordinary prompt text. An agent that wants only the caller's words reads the text after the first blank line of such a message.

stdout carries frames only, one JSON object per line. Write diagnostics to stderr. A line on stdout that is not JSON is ignored. stderr is kept and shown when the process exits early.

One JSON object per line. The launch environment carries `FAP_VERSION=1`, `FAP_THREAD`, `FAP_MODEL`, `FAP_PRESET`, `FAP_REASONING`, and, when a session is resumed, `FAP_SESSION` and `FAP_SESSION_FILE`.

Host to agent:

| Frame | Agent answers |
|---|---|
| `{ "type": "hello", "id": "h1", "fap": 1 }` | `{ "type": "ready", "id": "h1" }` once it can take a prompt |
| `{ "type": "prompt", "id": "p1", "turn_id": "t0001", "message": "..." }` | `{ "type": "ack", "id": "p1", "status": "active" }`, or `"queued"`, or `"rejected"` with `reason` |
| `{ "type": "steer", "id": "s1", "message": "..." }` | `{ "type": "ack", "id": "s1", "status": "applied" }` or `"not_applied"` |
| `{ "type": "abort" }` | ends the turn with `turn_ended` status `interrupted` |

Agent to host while a turn runs: `assistant` (`text`, appended to the answer), `thinking`, `notice`, `tool_start` (`id`, `name`, `input`), `tool_end` (`id`, `output`, `failed`; a failed one counts in the turn's `failures`), `usage` (`input_tokens`, `output_tokens`, `cache_read_tokens`, `thinking_tokens`, `cost_usd`), `session` (`id`, `file`). The last frame of every turn is `{ "type": "turn_ended", "status": "success" | "error" | "interrupted", "response"?, "error"? }`. When `response` is present it is the turn's answer; when absent, the answer is the `assistant` texts of the turn joined in order. `queued` in a prompt ack means the agent accepted the prompt but will start it after the turn it is running. The host still waits for that turn's own `turn_ended`.

A complete agent fits on one page: `scripts/tests/support/fake-fap.ts` is one.

## 6. Checking an attachment

Check a new agent the way a caller uses it. Run one thread, send a second message, then close it:

```js
const harness = connect()
const made = await harness.thread_create({ harness: "my-agent", prompt: "Reply with exactly: pong" })
// thread_read({ thread, wait_ms }) shows pong; a second thread_send continues the conversation;
// thread_close leaves no process behind.
```

The conformance kit (`scripts/conformance.ts`) checks a driver's mechanics: resume, interrupt, steer, recovery after a crash. It drives the agent through switches only a stand-in implements (`scripts/src/conformance/protocol.ts`), so it runs against a stand-in, not against your agent. The generic FAP driver already passes against `scripts/tests/support/fake-fap.ts`.

Your stand-in speaks FAP and also follows that protocol: it records its facts to the file in `HARNESS_KIT_RECORD` and honors `HARNESS_KIT_MODE` and `HARNESS_KIT_HOLD`. `fake-fap.ts` is a complete example to copy, but it imports the protocol module by a path relative to the repo, so a copy in a folder of your own dies on every launch. The kit hands every launch the module's absolute path in `HARNESS_KIT_PROTOCOL`; import it from there (not from a path under `$HOME`: the kit gives the stand-in a home of its own):

```ts
const { recordLaunch, recordFact, modesOf, holdTurn, holdReply, FAIL_TEXT, KIT_USAGE } = await import(
  process.env.HARNESS_KIT_PROTOCOL,
);
```

Then run:

```sh
bun ~/.agents/skills/omo-harness/scripts/conformance.ts --driver my-agent.json --binary my-stand-in.ts
```

`--binary` replaces the first word of the spec's `command`; the remaining words are still passed as its arguments. The kit executes the file directly, so it needs a shebang line (`#!/usr/bin/env bun`) and execute permission (`chmod +x my-stand-in.ts`).

The kit prints one line per clause (C01-C15), each `pass`, `fail` or `not_claimed`, and exits 1 on any `fail`. A clause the spec does not claim reads `not_claimed`, for example steer without `"steer": true`.

## 7. Errors

`code` is one of: `invalid_arguments`, `not_found`, `ambiguous_target`, `scope_denied`, `alias_taken`, `name_conflict`, `model_not_found`, `model_ambiguous`, `thinking_level_unsupported`, `message_too_large`, `cursor_stale`, `idempotency_conflict`, `unsupported`, `closed`, `harness_unavailable`, `device_unavailable`, `expected_turn_mismatch`, `driver_changed`, `writes_held`.

Act on `next_action`. It names the call that fixes the problem. `device_unavailable` keeps the thread and says when the device last answered. `driver_changed` means the spec or driver file changed since the thread was created: restore the file or create a new thread.

## 8. Other machines, and what FAP covers

A call to another machine crosses a Link. Where ssh, a command in `~/.config/omo-harness/links.json` or a provider passed to `connect({ pipes })` can hold a pipe to the machine, every call rides one pipe to `cli.ts link serve` there and herdr-core is not needed; over herdr-core each call is one remote command. `references/link.md` describes the routes and how one is chosen, the frames, what a failed call tells you, and the host id.

Two tables, generated in `scripts/coverage/`, say row by row how much of another protocol FAP covers. Each starts with a line of counts, and its check fails when a row is left unclassified:

- `references/coverage-acp.md`: every method, notification, content block and capability field of the ACP schema, stable and unstable, with the FAP call, event or host behaviour that covers it or the slice that plans it. `bun coverage/acp.ts --check` in `scripts/` fails on a row without a valid verdict, stable or not, and on a table that is not the one the verdicts render.
- `references/coverage-t3code.md`: the actions of T3 Code's provider adapter and `t3_*` tools, each `works` (with a test that calls the op), `partial`, `spec`, `planned` or `outside`. `bun coverage/t3code.ts --check` in `scripts/` fails on a row without a verdict and on a proof test that does not call its op.
