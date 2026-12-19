# The omo-harness SDK

Contents:
1. Loading and connecting
2. Results and error codes
3. Addressing a thread
4. Thread calls
5. Machine calls
6. Receipts
7. Events
8. Files on disk
9. Environment variables
10. Limits
11. Every call, from the registry

## 1. Loading and connecting

Bun 1.4 runs the sources directly and the SDK has no runtime dependency.

```js
const { connect, harness, brief, REPORT_SCHEMA, parseReport, eventLine, LEVELS, PRESETS } =
  await import(`${process.env.HOME}/.agents/skills/omo-harness/scripts/sdk.ts`)
```

`harness` is `connect()` made once at import. `connect(options)` makes another client:

| Option | Default | |
|---|---|---|
| `state_dir` | `$OMO_HARNESS_STATE`, else `~/.local/state/omo-harness` | Where threads are kept |
| `workspace` | `$OMO_HARNESS_WORKSPACE`, then `$PI_SESSION_CWD`, then the current folder | New threads run here; only its threads are visible by default |
| `bins` | `{}` | A binary per harness id, ahead of what the driver finds on PATH |
| `skill_roots` | `$OMO_HARNESS_SKILL_ROOTS` (path list), else omo's skill folders | Folders whose skills are handed over |
| `memory_root` | `$OMO_HARNESS_MEMORY_ROOT`, else `~/.omo/memory/agents` | Where omo keeps per-project memory |
| `home` | the user's home | |
| `env` | `process.env` | The environment every child of this client starts with; a name set to `""` where this process has a value reaches the child as an empty value, other empty values are dropped |
| `handed_env` | none | What a calling machine handed over; the device CLI sets it from `--envelope` so those values are compared and handed on as received |
| `tools` | none | The eval cell's `tool` object; with it, `omo` threads are created and driven through your thread tools |
| `pipes` | none | Pipe providers to other machines, asked first for each device; `references/link.md` section 5 |

A client has the thread calls of section 4, `here`, `device(name)`, `devices()`, `threadPort()`, `settings` (the resolved options) and `close()`, which stops this client's calls under way and its subscriptions on every route and lets its caller's route choices go (`references/link.md` section 3): a pipe another client of the same caller still rides goes on, and a later call chooses its route again.

It also has `call(op, params)`, which runs any call of section 11 by its name, and `subscribe(params)` and `watch_all(signal?)` (section 7). Beside `connect`, the module exports `op_list()`, every call with its `name`, `description`, input schema (`input`), `access`, `retry` and `internal`, from which the command line and the MCP server are built; and `host`, what this machine answers another machine with: `answer_call` (a call sent by `cli.ts call`, `forward` or `call-forwarded`), `events` and `poll` (a thread's events, as a stream or as short reads), `selector` (how such a stream names its thread), `identity` (the machine id and skill revision a health check reports) and `serve_link`, the far end of the pipe route, which `cli.ts link serve` runs. The faces read an answer they hold as unknown JSON and a flag of their command line with three more exports: `isRecord(value)` (an object that is not an array), `asText(value)` (a string, else `undefined`) and `option(args, name)` (the word after the flag `name`, else `undefined`).

## 2. Results and error codes

```ts
{ kind: "ok", ...fields }
{ kind: "error", error: { code, message, next_action?, details? } }
```

A call throws only for a corrupt state file or a bug. `events()` is the exception: it throws the refusal when the thread cannot be found or followed.

| Code | Meaning |
|---|---|
| `invalid_arguments` | A parameter is missing, mistyped or unknown; `thread_create` with `device` is refused here |
| `not_found`, `ambiguous_target`, `scope_denied` | The `thread` value matched nothing, several threads, or another workspace's thread |
| `alias_taken`, `name_conflict` | A live thread already holds that alias or name |
| `model_not_found`, `model_ambiguous`, `thinking_level_unsupported` | Model resolution failed |
| `message_too_large` | A message over 32768 bytes |
| `cursor_stale` | The cursor does not point into the transcript |
| `idempotency_conflict` | The key was used before with other arguments |
| `unsupported` | The harness lacks a preset, level, steer, fork, a model list or an event stream; or no `hc` or `ssh` to reach a machine |
| `closed` | The thread is closing or archived |
| `harness_unavailable` | The harness binary is not on that machine, or its model list failed |
| `device_unavailable` | Another machine, or the relay, did not answer. The thread or pointer is kept |
| `expected_turn_mismatch` | `expected_turn_id` is not the running turn |
| `driver_changed` | An external driver file changed or vanished since the thread was created |
| `writes_held` | A live thread under the same state folder already writes a resource the create names in `writes`; `details` gives `held`, `holder` and `holders` (`{ thread, name, held }` each) |

An `unsupported` refusal names the harness, the wanted value and the `supported` list in `details`.

A call to another machine that fails on its way there says how far it got in `details.link` and why in `details.reason`; `references/link.md` section 6 lists each reason and what to do about it.

## 3. Addressing a thread

A `thread` parameter takes, on this machine: the id, the alias, the name, or 8 or more leading characters of the id. `<device>/<whole-id>` matches only that complete thread UUID, including when the machine is `local` or named by an older printed relay label. Qualified names, aliases and prefixes return `not_found` (`not_a_whole_id`) before contacting the machine. A peer without protocol 5 returns `unsupported/device_skill_outdated`; the call is not downgraded. A device thread's name or alias also works when no local thread holds it. By default a client sees threads of its own workspace; `all_scope: true` reaches the others.

## 4. Thread calls

Section 11 lists every parameter of every call as the registry declares it. This section says what the calls do with them.

### `thread_create(params)`

| Parameter | Default | |
|---|---|---|
| `harness` | required | A harness id from `harnesses()` |
| `prompt` | none | First message. Without it the thread waits for `thread_send` |
| `name`, `alias` | `<harness>-<id tail>` | Unique among live threads |
| `cwd` | the workspace | Relative paths resolve against the workspace. Must be a folder on that machine |
| `model` | the driver's default | |
| `reasoning` | the harness's | One of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` the harness lists |
| `permission_preset` | `full-access` | `full-access`, `auto`, `accept-edits`, `read-only`, as the harness lists |
| `skills` | none | Handed-over skills the first turn must activate. Needs `prompt` |
| `handover` | `"all"` | `"all"`, `"none"` or `{ include, exclude, roots }`; ignored by `native` harnesses |
| `memory` | `"auto"` | `"auto"` or `{ dirs }` |
| `parent` | `"auto"` | `"auto"` (the calling omo session), `"none"`, or `{ thread, session_file?, origin? }` |
| `origin` | the caller | Who creates the thread (`references/fleet.md` section 1). Worked out from the caller's environment; a device create carries the calling machine's. Recorded once in `thread.json` |
| `add_dirs` | none | Extra folders, resolved against `cwd` |
| `extra_args` | none | Appended to the harness argv for a flag the driver does not model |
| `json_schema` | none | Schema each turn's final answer must satisfy. On a `strict_schema` surface its root must be an object without `anyOf`, every object in it must set `additionalProperties: false` and list every property in `required`, and it may not use `allOf`, `not`, `dependentRequired`, `dependentSchemas`, `if`, `then` or `else`; otherwise create (and a send to a thread holding such a schema) is refused `invalid_arguments` with `details.path` and `details.needs`, and the schema is never rewritten |
| `idempotency_key` | none | A repeated create with the same key returns the first thread |
| `writes` | none | The resources only this thread writes: PR refs (`owner/repo#12`), branches, file paths. Compared as strings after trimming, dropping a leading `./` and trailing slashes; an empty one is refused `invalid_arguments`. Kept in `thread.json` and shown in the fleet row. While a live (running or idle) thread under the same state folder lists one of them, the create is refused `writes_held`; once that thread is closed the resource is free. Concurrent creates naming one resource are admitted one at a time through the writer ledger, so exactly one of them wins. A create on another machine is checked there, against that machine's threads; a create through thread tools is refused `unsupported` (`writes_unsupported`), since omo keeps that thread |
| `fork_from` | none | A thread of the same harness; the new thread continues a copy of its conversation on the same surface. `unsupported` when that surface has no `fork` |
| `surface` | the first usable | Run on this surface (an id from the row's `surfaces`); `unsupported` with every surface's reason when it cannot run here. Never changes afterwards |
| `checks` | none | `[{ id, command, cwd?, inputs?, artifacts?, timeout_ms? }]`: commands the runner runs after every turn of the thread (below). Kept in `thread.json`, each `cwd` resolved against the thread's. A repeated or empty `id`, an empty `command` or a `timeout_ms` outside 1 to 3600000 (default 600000) is `invalid_arguments`. A thread made through the caller's thread tools or on a `relay` harness has no runner of ours beside its files: `unsupported` with reason `checks_unsupported`. A device create carries them to the device, whose runner runs them |

No `device`: call `device(name).thread_create`.

A harness is an ordered list of surfaces (ways of running it, such as the Agent SDK or print mode for claude). A create takes the first one that is located, usable and offers what the call needs (the preset, the reasoning level, `fork`), records its id as `surface` in `thread.json`, and the thread keeps it: a feature that surface lacks is refused `unsupported`, nothing falls to another surface. When none can run, the answer is `unsupported` with `details.surfaces: [{ id, reason, next_action? }]`.

Answers one of three shapes:

| Shape | When | Fields |
|---|---|---|
| Local | A thread kept on this machine, every `omo` thread through the CLI included | `thread` (view), `prompt?` (receipt), `skipped?` (skill folders left out, with reason) |
| Device | A process harness on another machine | `device`, `thread` (the device's view), `prompt?` (device receipt), `skipped?`, `pointer`, `idempotency_key` (generated if omitted) |
| Tools | `harness: "omo"` on a client connected with `tools` | `transport: "tools"`, `device`, `pointer`, `idempotency_key`, `thread`, `monitor: { type: "rpc", target }`, `prompt?` |

**Checks.** When a turn ends, whatever its status, the thread's runner (never the child) runs each check with `/bin/sh -c` in its `cwd` and writes `checks: [{ id, exit_code, input_hash, output_hash, artifact_hash, reused, ran_at, error? }]` into the turn's result, so `thread_read`'s `turn` shows them. `input_hash` covers the check's definition and the content on disk of every file its `inputs` name (a folder takes every file under it, a glob matches no dot file unless it names one, a missing path counts as missing), so an uncommitted edit changes it as much as a commit. `output_hash` covers the captured stdout and stderr; `artifact_hash` covers the files `artifacts` names after the run. A check whose `input_hash` and `artifact_hash` equal its last receipt's is not run again: that receipt comes back with `reused: true` and its own `ran_at`. A check that ran past its `timeout_ms` is killed with its process group and recorded `exit_code: 124` with `error: "timed_out: ..."`; one that could not start is `exit_code: 127` with `error: "not_started: ..."`; neither is ever reused. Receipts are observations beside the turn: a failing check never changes the turn's `status`.

A thread view holds `thread`, `name`, `alias?`, `harness`, `surface?` (absent on threads created before surfaces), `status` (`running`, `idle`, `archived`), `cwd`, `model`, `reasoning?`, `permission_preset`, `parent_thread?`, `origin?`, `handed_skills`, `memory_dirs`, `session_id?`, `turns`, `queued`, `last_turn?`, `created_at`, `updated_at`.

### `thread_send({ thread, message, delivery?, expected_turn_id?, summary?, idempotency_key?, all_scope? })`

Starts a turn on an idle thread. On a thread whose turn is running, `delivery` decides: `auto` (the default) steers the running turn where the harness lists `steer: true` and queues the message as its own turn behind it otherwise, `follow_up` always queues it with its own `turn_id`, and `steer` steers.

- `steer` on a harness without steer: `unsupported`, `next_action` says to send `follow_up` or interrupt first.
- `steer` with no running turn: queued as a follow-up.
- `steer` that a runner has not settled within 10 s: `{ thread, delivery: "steer", status: "pending", receipt_path }`; its receipt appears at that path.
- `steer` the runner could not offer: `{ thread, delivery: "steer", status: "failed", reason, receipt_path }`.
- A thread on a surface that attaches to a shared server (`shared_server`) refuses a client made with `connect({ env })`: `unsupported` with reason `env_not_shared`, before anything is queued. Send from a client made without `env`. `thread_interrupt` with no runner alive is refused the same way.

Otherwise the answer is a receipt (section 6).

`idempotency_key` makes a retry safe: a send repeated with the same key and the same arguments, after the first one returned or its process died, answers the first send's turn; with other arguments it is `idempotency_conflict`. Two sends with one key in flight at the same moment are not merged, so retry only after the first call has ended.

### `thread_read({ thread, cursor?, max_bytes?, wait_ms?, all_scope? })`

Answers `{ thread, items, truncated, next_cursor?, turn?, wait? }`.

- `items`: transcript entries `{ seq, turn_id, role: "user" | "assistant" | "tool", content, name? }`, the newest that fit `max_bytes` (default 131072, at most 1048576). `next_cursor` pages toward older ones.
- `turn`: the newest turn: `turn_id`, `status`, `result_path`, `events_path`, `summary?`, `response?`, `error?`, `structured_output?`, `structured_error?`, `usage?`, `cost_usd?`, `duration_seconds?`, `failures?`, `checks?` (the runner's check receipts, `thread_create` above). A device turn has `remote_result_path` and `remote_events_path` instead of the two paths.
- `wait_ms` (1 to 600000): first waits for the thread's turns to end, then reads; `wait: { waited_ms, ended }`. On a device reached over the per-call route the wait is split into calls of at most 45 s; on the pipe route it is one call.

A turn's status is `queued`, `running`, `success`, `error`, `canceled`, `interrupted` or `lost` (its runner died and the turn could not be recovered). `usage` is `{ input_tokens, output_tokens, thinking_tokens, cache_read_tokens, cache_write_tokens?, total_tokens }`.

`failures` is `{ count, since_last_edit }`, written when the turn ends: `count` is the turn's failed tool calls, `since_last_edit` those after its last successful file edit (`Edit`, `MultiEdit`, `Write`, `NotebookEdit`, `apply_patch`, `edit`, `write`, `write_to_file`, `replace_file_content`, `multi_replace_file_content`; every failure when nothing was edited). A `since_last_edit` above 0 is a failure the child did not edit its way past: read the transcript before trusting its answer. A failed shell call whose command is one simple `rg`, `grep`, `egrep`, `fgrep`, `test`, `[` or `diff` (past variable assignments and a `sh -c` wrapper) and whose exit code is 1 is a "no match" or "differs" answer and is not counted. The exit code comes from codex (both surfaces), and from the failed answer's text for Claude Code (`Exit code <n>`) and pi, omp and omo (`Command exited with code <n>`); a call whose exit code is not told counts. `failures` is absent on a terminal surface, which reports no tool calls (`tool_calls_unreported`), and on turns that ended before the field existed. codex `exec` reports only shell calls, so its `since_last_edit` equals `count`.

A tools `omo` thread answers `{ transport: "tools", device, thread, address, items, truncated, next_cursor?, wait? }`; `thread` is the receiver's bare thread ID and `address` its reusable `<machine>/<thread>` form.

### The rest

| Call | Answers |
|---|---|
| `thread_list({ state?, all_scope? })` | `{ threads, scope }`; `state` defaults to `["running", "idle"]`. Top level: this machine's threads, then device rows `{ thread, device, name, harness, pointer?, state?, last_seen?, status?, stale?, reason?, view? }`. A tools pointer saved before receivers were recorded lists at its stored placement; one whose thread is not a whole ID lists by its pointer ID with `reason: "not_a_whole_id"`, the refusal a qualified call to it gets. One such row never fails the list |
| `thread_interrupt({ thread, turn_id? })` | Only stops a running turn. A queued or finished ID leaves all turns alone. The omo CLI can stop only a session: with a matching local turn ID it sends nothing and returns `interrupted: false, reason: "session_only"`. Omit the ID only if you intend to stop whichever turn is running. An unconfirmed stop returns `delivery_unknown`. |
| `thread_retract({ thread, turn_id, idempotency_key? })` | `{ thread, turn_id, retracted, reason, status }`. Withdraws a queued turn (a `follow_up` that has not started): it never runs, `reason: "retracted"`, `status: "canceled"`. A turn that already started or ended answers `retracted: false, reason: "too_late"` with its status. A runner and a retract take a queued turn by the same claim, so exactly one of them gets it. A turn the thread does not have is `not_found`; a steer is `invalid_arguments`. A device thread is retracted on its machine; an omo thread of the thread tools answers `unsupported` with reason `retract_unsupported`, before anything is asked |
| `thread_close({ thread, force?, graceful?, wait_ms? })` | `{ thread, closed, reason, canceled_turns? }`; `reason` is `closed`, `already_closed` or `turn_running`. `force` stops and drops open turns; `graceful` waits up to `wait_ms` (default 30000) first. Removes the handover folder and context text, keeps the transcript |
| `thread_rename({ thread, name?, alias? })` | `{ thread }` |
| `thread_set_model({ thread, model, provider? })` | `{ thread }`; `provider` joins as `provider/model` |
| `thread_set_reasoning({ thread, level, scope? })` | `{ thread }`; `scope: "turn"` is refused |
| `models({ harness, refresh? })` | `{ harness, default?, models: [{ id, label }] }`, read from the first usable surface that can list models. A harness with none answers `unsupported` with reason `models_unlisted` and takes any name |
| `events({ thread, replay?, until_idle?, from_turn?, from_seq?, all_scope?, signal? })` | An async iterator of events (section 7). `signal`, an `AbortSignal`, is the consumer's and no parameter of the call: when it fires the stream ends, and a `next()` still waiting resolves done, which `return()` on the iterator cannot do while that `next()` waits |

## 5. Machine calls

| Call | Answers |
|---|---|
| `harness.devices()` | `{ transport, devices: [{ name, state, local, relay, route? }], relay_error?, reach_error? }`. `local` is this machine. `transport` is `hc` or `ssh`; under ssh only `local` and the relay's devices are listed, and any host you can log in to works. `route` is the route this caller chose to the machine, as its link record keeps it (`references/link.md` section 7): `{ kind: "pipe" \| "exec", via, reason?: "old_skill", at }`, where `exec` with `old_skill` says the skill there has no `link serve`, so calls take the per-call route. It is absent for `local`, for a machine this caller has not called yet, for one reached over herdr-core with no pipe to hold (no choice is recorded there), for a relay device whose name the reach does not take, and under `OMO_HARNESS_LINK=exec`. `relay_error` and `reach_error` say why the relay's or herdr-core's list could not be read |
| `harness.device(name)` | A client whose calls run on that machine: `harnesses`, `models`, `thread_*`, `events`, `install`, `call`, and `name`. `device("local")` is `here` |
| `harness.fleet({ machines?, include_archived?, timeout_ms? })` | A `FleetSnapshot` of every reachable machine: `{ as_of, machines, nodes, roots, external }`. A machine that fails or does not answer within `timeout_ms` (default 20000) is a row `unreachable` with its error. See `references/fleet.md` |
| `harness.fleet_events(params)` | An async iterator of `FleetEvent`s: a snapshot first, then `upsert`, `remove`, `machine`, and `resync` for a consumer that fell behind |
| `device(name).call("fleet_local", { include_archived? })` | `{ machine, as_of, nodes, skill_head?, error? }`: that machine's own threads as fleet rows, every workspace. `fleet_local` is internal, so no client has a method for it |
| `device(name).harnesses({ account? })` | `{ device, harnesses, rejected, reach_error?, relay_error? }`. A row: `id`, `label`, `origin` (`builtin` or `external`), `capabilities`, `default_model?`, `binary`, `version`, `available`, `route` (`local`, `reach`, `relay`), `surfaces` and, with `account: true`, `account`. `surfaces` lists, in the order a create tries them, `{ id, label, available, reason?, next_action?, capabilities, binary?, version? }`; the row's `capabilities`, `available`, `binary` and `version` are those of the first available one. `account` is `{ signed_in, kind?, detail? }` from that surface, read without a turn, and absent when it cannot tell. `rejected` lists driver files that failed to load, `{ path, reason }` |
| `device(name).install({ ref? })` | `{ device, ok, head?, bun, shipped?, repository_unreachable?, detail? }`. Clones the skill to `~/.omo-harness-skill-src`, checks out `ref` (default `origin/main`) and links `~/.agents/skills/omo-harness`. Stops when that path is a plain folder (exit 3). It rides the route the Link takes there (`references/link.md` section 4): over a pipe from `links.json` or `connect({ pipes })` the skill there installs itself, else one command over herdr-core or ssh. When that machine's git cannot reach GitHub, the caller fetches its own checkout (when it can), resolves `ref` there and ships that commit as a git bundle over the same route; `shipped` names it, and the far side refuses any other HEAD. `repository_unreachable: true` says that machine's git could not reach GitHub and nothing was shipped. A reach whose own words prove it never started the install (a machine herdr-core does not know, an ssh session that never opened) answers `device_unavailable`, `details.via` naming the reach. `bun` says whether bun is on that machine's PATH, however the install ends |
| `harness.threadPort()` | `{ list, read, send }` in the shape omo's relay helpers (`sendToThreads`, `readThreads`) take; rows are `{ thread, name, machine? }` |

`hello` is the handshake a caller's Link asks before it sends calls to another machine:

```ts
{ kind: "ok", link: 1, ops, access: "full", preset_ceiling: "full-access", host_id, skill_head? }
```

`ops` names every call the skill there answers, `host_id` is the id that machine keeps in `<state_dir>/host.json`, and `skill_head` is the commit its skill is checked out at. No face offers the call: `echo '{}' | bun cli.ts call hello` prints this machine's answer, and `harness.device(name).call("hello", {})` asks another machine's. A skill from before the handshake answers it with `unsupported` and `next_action: device("<name>").install()`.

A `capabilities` object: `steer`, `resume`, `fork` (booleans), `structured_output` (`native`, `prompted`), `usage` (`tokens`, `tokens+cost`, `none`), `presets`, `reasoning`, `handover` (`native`, `skill-dir`, `index`), `models` (`listed`, `free`), `placement` (`local`, `relay`), `message_on_argv: true` where the message is visible in the process list, `strict_schema: true` where `json_schema` is enforced as strict structured output (codex's `app-server`, `app-server-own` and `exec`), `tool_calls_unreported: true` where the harness reports no tool calls and its turns carry no `failures` (every `terminal` surface), `account: true` where the sign-in is readable without a turn, and `live_reconfigure: true` where a model or reasoning change reaches the running conversation at its next turn.

## 6. Receipts

Local (`thread_send`, and `prompt` of a local create):

```ts
{ thread, turn_id, delivery: "new_turn" | "steer" | "follow_up" | "uncertain",
  result_path, events_path, watch_command, transport?: "cli" }
```

`follow_up` means queued behind a running turn; `uncertain` is a steer that may or may not have reached the turn. `transport: "cli"` marks an `omo` thread driven through the omo CLI.

Device:

```ts
{ device, thread, turn_id, delivery, remote_result_path, remote_events_path, watch_command }
```

The paths name files on that machine. `watch_command` is a command for this machine, the same whatever the route: `OMO_HARNESS_STATE='<state_dir>' bun '<this skill>/scripts/cli.ts' watch '<device>/<thread>' --from '<turn_id>'`. It follows the thread through the Link (`references/link.md`), so it needs no shell of its own on the device.

Tools (`omo` with `connect({ tools })`):

```ts
{ transport: "tools", thread, device, monitor: { type: "rpc", target }, turn_id?, delivery? }
```

## 7. Events

`events()` yields stored events whole, each with `seq`, `turn_id` and `at`:

| kind | Fields |
|---|---|
| `turn_started` | `model` |
| `tool` | `name`, `content` (the input at start, the output at end), `failed?` |
| `assistant` | `text`, the answer text gathered until a tool starts or the turn ends |
| `steered` | `steer_id` |
| `turn_ended` | `status`, `response`, `error?` |
| `idle` | none; only with `until_idle`, once no runner holds the thread |

A runner has no human to ask: every approval or question a harness raises (`command`, `file_change`, `permission`, `question`, `other`) is answered by the thread's preset and logged as a `notice` such as `declined command (read-only)`. `full-access` allows every kind but `question`, `accept-edits` allows `file_change`, `auto` and `read-only` decline. `thinking`, `usage` and `notice` events stay in `events.ndjson` and are not yielded. Without `replay`, `from_turn` or `from_seq`, a stream skips turns that had already ended. `eventLine(event)` renders the one-line form `watch` prints. While a stream waits for a thread's next change it counts in that thread's fleet row (`watched`); a process that stops on a signal can `await release_watches()` (exported beside `connect`) before it exits, so its streams stop counting at once instead of at the next fleet read. Tools `omo` threads refuse `events()` with `unsupported`.

`subscribe({ thread, replay?, until_idle?, from_turn?, from_seq?, all_scope? })` follows a thread of this machine through its Link: its first value is `{ kind: "cursor", seq }`, the `seq` the events after it start after, so a caller that loses the stream can resume with `from_seq: seq + 1` and miss nothing.

`watch_all(signal?)` yields `{ name, event }` for every thread of the state folder and every open device thread this machine created, until `signal` aborts; `cli.ts watch --all` prints it. A device subscription that drops after its start came back goes on from the last `seq` it yielded, on every route, and prints nothing. One cut before its start came back ends with `cursor_unknown` and yields `{ name, notice }`, because its redial begins where the thread stands then and events in between may be missing; a reach this machine could not start at all, such as an `ssh` that fails with `ENOENT`, yields a notice too. Either is dialled again on the next change.

## 8. Files on disk

```text
<state_dir>/
  idempotency/<hash>.json              one per idempotency key
  remotes/<pointer id>.json            device and tools threads this machine created
  lineage/<id>.json                    the thread a session or remote id ran as (never removed)
  fleet/machines.json                  machines that answered a fleet read
  host.json                            this machine's host id, made once
  links/<device>.json                  what this caller learned about a device (references/link.md)
  threads/<thread id>/
    thread.json                        the record: harness, driver pin, surface, cwd, model, preset,
                                       binary, and origin, who created it (surface and origin
                                       written once)
    session.json                       the harness's session id (and file), written by the runner
    context.txt                        the handover text of an index or native harness
    schema.json                        json_schema, when given
    checks.json                        the last receipt of each check that ran to its exit
    events.ndjson                      every event with seq, one JSON object per line
    runner.log                         the runner's stderr
    handover/                          agy only: pointer skills and the rule file
    rpc/                               logs of conversation children
    closing/                           the close guard
    turns/t0001/
      request.json  claim.json  result.json  raw.ndjson  stderr.log
      interrupt.json  steer.json  steer-state.json  receipt.json  dispatch.json
```

`request.json` holds the message. `result.json` appears when the turn ends. A steer takes the next number too, in a slot holding `steer.json` instead of `request.json`, and that slot ends with a `result.json` as well: a steer refused by the harness becomes a turn there and ends as one; a steer that went into the running turn ends `{ status: "steered", steered_into, delivery }` (`delivery` is `uncertain` when it may not have reached it); a steer no harness was offered ends `{ status: "error", error }`. Only a slot with `request.json` is a turn, and only turns are counted by `thread_read`. One runner process per thread takes queued turns in order and exits when the queue is empty; it is detached from the process that started it.

## 9. Environment variables

| Variable | |
|---|---|
| `OMO_HARNESS_STATE` | State folder |
| `OMO_HARNESS_WORKSPACE` | Workspace |
| `OMO_HARNESS_SKILL_ROOTS` | Skill folders, a path list |
| `OMO_HARNESS_MEMORY_ROOT` | Memory root |
| `OMO_HARNESS_DRIVERS` | Extra driver folders, a path list, after `~/.config/omo-harness/drivers` |
| `OMO_HARNESS_TRANSPORT` | `hc` or `ssh`, to force the reach |
| `OMO_HARNESS_KILL_AFTER_MS` | How long an interrupted turn may take before its process group is killed (default 10000) |
| `OMO_HARNESS_RELAY_POLL_MS` | How often an `omo` turn polls the relay (default 3000) |
| `OMO_HARNESS_POINTER_RESCAN_MS` | How often `watch --all` rescans device pointers |
| `OMO_HARNESS_VIA` | Set by the SDK on a call that arrived over herdr-core |
| `OMO_HARNESS_THREAD` | Set by the runner for every child: its own thread id. A thread it creates records it as the creator |
| `OMO_HARNESS_MACHINE` | Set by the runner for every child: the machine id. Read as this machine's id in node ids; default the whole host name, under the machine-id rule (`references/link.md` section 7) |
| `OMO_HARNESS_SERVE_TOKEN` | The bearer token `cli.ts serve` requires; needed to bind off the loopback |
| `OMO_HARNESS_LINK` | `exec` keeps every call to another machine on the per-call route; `pipe` requires a pipe and refuses the call when none can be held (`references/link.md` section 3) |
| `OMO_HARNESS_LINK_STRICT` | `1` passes every parameter and result of a call on this machine through JSON, as a call to another machine is; this machine's part of `fleet_events` and `watch_all` does not cross its Link, so it is not passed (`references/link.md` section 1) |

Every child gets the client's environment minus an empty or missing `SSL_CERT_FILE` or `SSL_CERT_DIR`. The `omo` and `omo-compatible` children also lose `PI_*`, `SENPI_*` and `OMO_*`. After that scrub every child is given `OMO_HARNESS_THREAD` and `OMO_HARNESS_MACHINE`.

## 10. Limits

- A message is at most 32768 bytes. Put a long text in a file and name the file.
- `wait_ms` is at most 600000; `max_bytes` at most 1048576.
- A remote call times out after 120 s, a fleet read of one machine after 20 s; a device name is letters, digits, `.`, `_` and `-`.
- An origin keeps at most 32 ancestors.
- No harness forks a thread.

### Reusing a read or send result

On success, `thread_read` and `thread_send` return `address`, a complete `<machine>/<whole-thread-id>` suitable as the next call's `thread`. This also applies to keyed send replays. On a reach, `device` still names the actual transport destination (for example `coord[CLI]`); it need not be the machine spelling in `address`. Sending to a fleet ID such as `coordinator/<uuid>` returns that same address. A bare selector returns the resolved thread's address, not its title or prefix. A bound tools result uses the stable relay device and session ID. The existing `thread`, `device` and `turn_id` fields keep their meanings: a thread-tools result still returns the receiver's thread ID in `thread`, and only `address` adds its machine. A thread-tools `monitor.target` is that address, so it can be watched from another machine.

An optional `tools.callById({ op, device, thread, ...params })` handles a relay operation only if the receiver can bind that whole ID (and any named `turn_id`) atomically. Do not implement it by looking up a title and invoking a second resolving API. The SDK asks for it with `in`, so a port that reads a function for every name (omo's eval `tool`) counts as lacking it. Without that capability, a qualified read goes to `thread_read` with the qualified address and answers only if that whole thread ID answered; any other qualified relay operation is refused before dispatch (`identity_unbound`, or `session_only` for a named interrupt).

## 11. Every call, from the registry

Each call is declared once, as an op under `scripts/src/ops/`. The SDK, the command line (`cli.ts call <op>`, `cli.ts thread <verb>`) and the MCP server (`cli.ts mcp`) are built from that declaration, and the table below is rendered from it by `op_list()`. In `scripts/`, `bun tools/render-reference.ts` checks that the table here is the rendered one and `--write` renders it again; a test runs the same check, so a schema changed without `--write` fails `bun run verify`.

The command line and the MCP server run a call on another machine as `harness.device(name)` does. `cli.ts thread <verb>`, `install`, `harnesses` and `models` take `--device <name>`, and every MCP tool takes an optional `device` argument beside the call's own, except `devices` and `fleet`, which answer for every machine at once. `cli.ts thread <verb>` prints a refusal from that machine, such as `device_unavailable` for one that does not answer, as `error: <code>: <message>` and exits 1, and an MCP tool returns it with `isError: true`. `device` belongs to the faces and is no parameter of the call, so the table below does not list it; a thread named `<device>/<thread>` reaches its machine without it.

A call's first row gives its access level and its retry class. The access level (`read`, `operate`, `full`) is declared on every call, `hello` reports the link's own (`full`), and nothing enforces either yet. A `read` call changes nothing, so the pipe route sends it once more on a fresh pipe when its answer was lost; a `write` call is never sent twice, and on the pipe route its lost answer is `delivery_unknown` (`references/link.md` section 6). `(internal)` marks a call that no face offers (`cli.ts thread`, `cli.ts mcp`) and no client has a method for: the Link asks `hello`, another machine asks `thread_receipt`, and `fleet()` reads `fleet_local`. `call(op, params)` still runs each of them by name.

Each parameter row gives what the parameter takes and its description, both from its schema in `scripts/src/ops/fields.ts`. `required` means the schema refuses the call without it, and a parameter given as `null` counts as left out. A call may refuse more than its schema says: `thread_create` without `harness` answers `invalid_arguments` with the harness ids it takes.

<!-- calls: rendered from op_list() by scripts/tools/render-reference.ts; change src/ops, then run it with --write -->
| Call | Access | Retry | Parameter | Takes | Description |
| --- | --- | --- | --- | --- | --- |
| `thread_receipt` (internal) | read | read | | | Look up the receipt for a keyed mutation. |
| `thread_receipt` (internal) | read | read | any field | any JSON | The original keyed call. |
| `thread_create` | operate | write | | | Create a thread. |
| `thread_create` | operate | write | `harness` | string | A harness id, as harnesses lists them. |
| `thread_create` | operate | write | `prompt` | string | First message; without it the thread waits. |
| `thread_create` | operate | write | `name` | string | Unique among live threads. |
| `thread_create` | operate | write | `alias` | string | A second name, unique among live threads. |
| `thread_create` | operate | write | `cwd` | string | A folder there. Default: the workspace. |
| `thread_create` | operate | write | `model` | string | A model id, as models lists them. |
| `thread_create` | operate | write | `idempotency_key` | string | A repeat with this key answers the first. |
| `thread_create` | operate | write | `fork_from` | string | A thread of the harness to continue a copy of. |
| `thread_create` | operate | write | `surface` | string | A surface id. Default: the first usable. |
| `thread_create` | operate | write | `reasoning` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | Default: the harness's. |
| `thread_create` | operate | write | `permission_preset` | `full-access`, `auto`, `accept-edits`, `read-only` | Default: full-access. |
| `thread_create` | operate | write | `skills` | list of strings | Skills the first turn activates. |
| `thread_create` | operate | write | `add_dirs` | list of strings | Extra folders, against cwd. |
| `thread_create` | operate | write | `extra_args` | list of strings | Appended to the harness argv. |
| `thread_create` | operate | write | `handover` | `all`, `none` or object | The skills handed over. Default: all. |
| `thread_create` | operate | write | `memory` | `auto` or object | The memory folders named. Default: auto. |
| `thread_create` | operate | write | `parent` | `auto`, `none` or object | The session the child reads. Default: auto, the calling one. |
| `thread_create` | operate | write | `origin` | object | Who creates the thread. |
| `thread_create` | operate | write | `json_schema` | object | What each answer satisfies. |
| `thread_create` | operate | write | `writes` | list of strings | PR refs, branches or files no other live thread may write. |
| `thread_create` | operate | write | `checks` | list of objects | Commands the runner runs after every turn; receipts in turn.checks. |
| `thread_send` | operate | write | | | Send a message to a thread. |
| `thread_send` | operate | write | `thread` | string; required | Id, name, alias, or &lt;device&gt;/&lt;whole id&gt;. |
| `thread_send` | operate | write | `all_scope` | boolean | Reach every workspace's threads. |
| `thread_send` | operate | write | `message` | string; required | The prompt of a turn. |
| `thread_send` | operate | write | `delivery` | `auto`, `steer`, `follow_up` | Default: auto. |
| `thread_send` | operate | write | `expected_turn_id` | string | The running turn the message is for. |
| `thread_send` | operate | write | `summary` | string | A short label the turn is shown with. |
| `thread_send` | operate | write | `idempotency_key` | string | A repeat with this key answers the first. |
| `thread_interrupt` | operate | write | | | Interrupt a thread's active turn. |
| `thread_interrupt` | operate | write | `thread` | string; required | Id, name, alias, or &lt;device&gt;/&lt;whole id&gt;. |
| `thread_interrupt` | operate | write | `all_scope` | boolean | Reach every workspace's threads. |
| `thread_interrupt` | operate | write | `turn_id` | string | Stop only this turn, if it is running. |
| `thread_retract` | operate | write | | | Withdraw a queued message before its turn starts. |
| `thread_retract` | operate | write | `thread` | string; required | Id, name, alias, or &lt;device&gt;/&lt;whole id&gt;. |
| `thread_retract` | operate | write | `all_scope` | boolean | Reach every workspace's threads. |
| `thread_retract` | operate | write | `idempotency_key` | string | A repeat with this key answers the first. |
| `thread_retract` | operate | write | `turn_id` | string; required | The queued turn to withdraw, as thread_send answered it. |
| `thread_set_model` | operate | write | | | Change a thread's model. |
| `thread_set_model` | operate | write | `thread` | string; required | Id, name, alias, or &lt;device&gt;/&lt;whole id&gt;. |
| `thread_set_model` | operate | write | `all_scope` | boolean | Reach every workspace's threads. |
| `thread_set_model` | operate | write | `idempotency_key` | string | A repeat with this key answers the first. |
| `thread_set_model` | operate | write | `model` | string; required | A model id, as models lists them. |
| `thread_set_model` | operate | write | `provider` | string | Joins the model as provider/model. |
| `thread_set_reasoning` | operate | write | | | Change a thread's reasoning level. |
| `thread_set_reasoning` | operate | write | `thread` | string; required | Id, name, alias, or &lt;device&gt;/&lt;whole id&gt;. |
| `thread_set_reasoning` | operate | write | `all_scope` | boolean | Reach every workspace's threads. |
| `thread_set_reasoning` | operate | write | `idempotency_key` | string | A repeat with this key answers the first. |
| `thread_set_reasoning` | operate | write | `level` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; required | A reasoning level the harness lists. |
| `thread_set_reasoning` | operate | write | `scope` | `session`, `turn` | Only session is honored. |
| `thread_close` | operate | write | | | Close a thread. |
| `thread_close` | operate | write | `thread` | string; required | Id, name, alias, or &lt;device&gt;/&lt;whole id&gt;. |
| `thread_close` | operate | write | `all_scope` | boolean | Reach every workspace's threads. |
| `thread_close` | operate | write | `force` | boolean | Stop the running turn and drop queued ones. |
| `thread_close` | operate | write | `graceful` | boolean | Wait for the running turn to end. |
| `thread_close` | operate | write | `wait_ms` | integer | Wait for the running turn first; at most 600000. |
| `thread_list` | read | read | | | List threads in scope. |
| `thread_list` | read | read | `all_scope` | boolean | Reach every workspace's threads. |
| `thread_list` | read | read | `state` | list of `running`, `idle`, `archived` | Default: running and idle. |
| `thread_read` | read | read | | | Read a thread. |
| `thread_read` | read | read | `thread` | string; required | Id, name, alias, or &lt;device&gt;/&lt;whole id&gt;. |
| `thread_read` | read | read | `all_scope` | boolean | Reach every workspace's threads. |
| `thread_read` | read | read | `cursor` | string | An earlier read's next_cursor: older items. |
| `thread_read` | read | read | `max_bytes` | integer | Default 131072, at most 1048576. |
| `thread_read` | read | read | `wait_ms` | integer | Wait for the running turn first; at most 600000. |
| `thread_rename` | operate | write | | | Change a thread's name or alias. |
| `thread_rename` | operate | write | `thread` | string; required | Id, name, alias, or &lt;device&gt;/&lt;whole id&gt;. |
| `thread_rename` | operate | write | `all_scope` | boolean | Reach every workspace's threads. |
| `thread_rename` | operate | write | `idempotency_key` | string | A repeat with this key answers the first. |
| `thread_rename` | operate | write | `name` | string | Unique among live threads. |
| `thread_rename` | operate | write | `alias` | string | A second name, unique among live threads. |
| `harnesses` | read | read | | | List harnesses and available surfaces. |
| `harnesses` | read | read | `account` | boolean | Add each row's sign-in state. |
| `models` | read | read | | | List a harness's models. |
| `models` | read | read | `harness` | string; required | A harness id, as harnesses lists them. |
| `models` | read | read | `refresh` | boolean | Ask the harness again, past the cache. |
| `hello` (internal) | read | read | | | Report the link version and supported operations. |
| `fleet` | read | read | | | Read a fleet snapshot. |
| `fleet` | read | read | `machines` | `all`, `local` or list of strings | all, local, or machine names. Default: all. |
| `fleet` | read | read | `include_archived` | boolean | Also list archived threads. |
| `fleet` | read | read | `timeout_ms` | number | Per machine. Default 20000. |
| `fleet_local` (internal) | read | read | | | Read one device's fleet rows. |
| `fleet_local` (internal) | read | read | `include_archived` | boolean | Also list archived threads. |
| `devices` | read | read | | | List the devices available for threads. |
| `install` | full | write | | | Install the skill on a device. |
| `install` | full | write | `ref` | string | What to check out. Default: origin/main. |
| `install` | full | write | `shipped` | string | The whole commit id bundle carries; install checks out exactly it. |
| `install` | full | write | `bundle` | string | A base64 git bundle of shipped, for a machine whose git cannot reach GitHub. |
| `install` | full | write | any other field | | Dropped before the call runs. |
<!-- calls: end -->
