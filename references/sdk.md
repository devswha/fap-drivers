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

A client has the thread calls of section 4, `here`, `device(name)`, `devices()`, `threadPort()` and `settings` (the resolved options).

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

An `unsupported` refusal names the harness, the wanted value and the `supported` list in `details`.

## 3. Addressing a thread

A `thread` parameter takes, on this machine: the id, the alias, the name, or 8 or more leading characters of the id. `<device>/<whole-id>` matches only that complete thread UUID, including when the machine is `local` or named by an older printed relay label. Qualified names, aliases and prefixes return `not_found` (`not_a_whole_id`) before contacting the machine. A peer without protocol 5 returns `unsupported/device_skill_outdated`; the call is not downgraded. A device thread's name or alias also works when no local thread holds it. By default a client sees threads of its own workspace; `all_scope: true` reaches the others.

## 4. Thread calls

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
| `fork_from` | none | A thread of the same harness; the new thread continues a copy of its conversation on the same surface. `unsupported` when that surface has no `fork` |
| `surface` | the first usable | Run on this surface (an id from the row's `surfaces`); `unsupported` with every surface's reason when it cannot run here. Never changes afterwards |

No `device`: call `device(name).thread_create`.

A harness is an ordered list of surfaces (ways of running it, such as the Agent SDK or print mode for claude). A create takes the first one that is located, usable and offers what the call needs (the preset, the reasoning level, `fork`), records its id as `surface` in `thread.json`, and the thread keeps it: a feature that surface lacks is refused `unsupported`, nothing falls to another surface. When none can run, the answer is `unsupported` with `details.surfaces: [{ id, reason, next_action? }]`.

Answers one of three shapes:

| Shape | When | Fields |
|---|---|---|
| Local | A thread kept on this machine, every `omo` thread through the CLI included | `thread` (view), `prompt?` (receipt), `skipped?` (skill folders left out, with reason) |
| Device | A process harness on another machine | `device`, `thread` (the device's view), `prompt?` (device receipt), `skipped?`, `pointer`, `idempotency_key` (generated if omitted) |
| Tools | `harness: "omo"` on a client connected with `tools` | `transport: "tools"`, `device`, `pointer`, `idempotency_key`, `thread`, `monitor: { type: "rpc", target }`, `prompt?` |

A thread view holds `thread`, `name`, `alias?`, `harness`, `surface?` (absent on threads created before surfaces), `status` (`running`, `idle`, `archived`), `cwd`, `model`, `reasoning?`, `permission_preset`, `parent_thread?`, `origin?`, `handed_skills`, `memory_dirs`, `session_id?`, `turns`, `queued`, `last_turn?`, `created_at`, `updated_at`.

### `thread_send({ thread, message, delivery?, expected_turn_id?, summary?, idempotency_key?, all_scope? })`

Starts a turn, or queues the message behind the running one. `delivery` is `auto` (default), `follow_up` or `steer`.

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
- `turn`: the newest turn: `turn_id`, `status`, `result_path`, `events_path`, `summary?`, `response?`, `error?`, `structured_output?`, `structured_error?`, `usage?`, `cost_usd?`, `duration_seconds?`. A device turn has `remote_result_path` and `remote_events_path` instead of the two paths.
- `wait_ms` (1 to 600000): first waits for the thread's turns to end, then reads; `wait: { waited_ms, ended }`. On a device the wait is split into calls of at most 45 s.

A turn's status is `queued`, `running`, `success`, `error`, `canceled`, `interrupted` or `lost` (its runner died and the turn could not be recovered). `usage` is `{ input_tokens, output_tokens, thinking_tokens, cache_read_tokens, cache_write_tokens?, total_tokens }`.

A tools `omo` thread answers `{ transport: "tools", device, thread, address, items, truncated, next_cursor?, wait? }`; `thread` is the receiver's bare thread ID and `address` its reusable `<machine>/<thread>` form.

### The rest

| Call | Answers |
|---|---|
| `thread_list({ state?, all_scope? })` | `{ threads, scope }`; `state` defaults to `["running", "idle"]`. Top level: this machine's threads, then device rows `{ thread, device, name, harness, pointer?, state?, last_seen?, status?, stale?, reason?, view? }`. A tools pointer saved before receivers were recorded lists at its stored placement; one whose thread is not a whole ID lists by its pointer ID with `reason: "not_a_whole_id"`, the refusal a qualified call to it gets. One such row never fails the list |
| `thread_interrupt({ thread, turn_id? })` | Only stops a running turn. A queued or finished ID leaves all turns alone. The omo CLI can stop only a session: with a matching local turn ID it sends nothing and returns `interrupted: false, reason: "session_only"`. Omit the ID only if you intend to stop whichever turn is running. An unconfirmed stop returns `delivery_unknown`. |
| `thread_close({ thread, force?, graceful?, wait_ms? })` | `{ thread, closed, reason, canceled_turns? }`; `reason` is `closed`, `already_closed` or `turn_running`. `force` stops and drops open turns; `graceful` waits up to `wait_ms` (default 30000) first. Removes the handover folder and context text, keeps the transcript |
| `thread_rename({ thread, name?, alias? })` | `{ thread }` |
| `thread_set_model({ thread, model, provider? })` | `{ thread }`; `provider` joins as `provider/model` |
| `thread_set_reasoning({ thread, level, scope? })` | `{ thread }`; `scope: "turn"` is refused |
| `models({ harness, refresh? })` | `{ harness, default?, models: [{ id, label }] }`, read from the first usable surface that can list models. A harness with none answers `unsupported` with reason `models_unlisted` and takes any name |
| `events({ thread, replay?, until_idle?, from_turn?, from_seq?, all_scope? })` | An async iterator of events (section 7) |

## 5. Machine calls

| Call | Answers |
|---|---|
| `harness.devices()` | `{ transport, devices: [{ name, state, local, relay }], relay_error? }`. `local` is this machine. `transport` is `hc` or `ssh`; under ssh only `local` and the relay's devices are listed, and any host you can log in to works |
| `harness.device(name)` | A client whose calls run on that machine: `harnesses`, `models`, `thread_*`, `events`, `install`, `fleet_local`, and `name`. `device("local")` is `here` |
| `harness.fleet({ machines?, include_archived?, timeout_ms? })` | A `FleetSnapshot` of every reachable machine: `{ as_of, machines, nodes, roots, external }`. A machine that fails or does not answer within `timeout_ms` (default 20000) is a row `unreachable` with its error. See `references/fleet.md` |
| `harness.fleet_events(params)` | An async iterator of `FleetEvent`s: a snapshot first, then `upsert`, `remove`, `machine`, and `resync` for a consumer that fell behind |
| `device(name).fleet_local({ include_archived? })` | `{ machine, as_of, nodes, skill_head?, error? }`: that machine's own threads as fleet rows, every workspace |
| `device(name).harnesses({ account? })` | `{ device, harnesses, rejected, reach_error?, relay_error? }`. A row: `id`, `label`, `origin` (`builtin` or `external`), `capabilities`, `default_model?`, `binary`, `version`, `available`, `route` (`local`, `reach`, `relay`), `surfaces` and, with `account: true`, `account`. `surfaces` lists, in the order a create tries them, `{ id, label, available, reason?, next_action?, capabilities, binary?, version? }`; the row's `capabilities`, `available`, `binary` and `version` are those of the first available one. `account` is `{ signed_in, kind?, detail? }` from that surface, read without a turn, and absent when it cannot tell. `rejected` lists driver files that failed to load, `{ path, reason }` |
| `device(name).install({ ref? })` | `{ device, ok, head?, bun, detail? }`. Clones the skill to `~/.omo-harness-skill-src`, checks out `ref` (default `origin/main`) and links `~/.agents/skills/omo-harness`. Stops when that path is a plain folder (exit 3) or GitHub is unreachable (`no GitHub access`) |
| `harness.threadPort()` | `{ list, read, send }` in the shape omo's relay helpers (`sendToThreads`, `readThreads`) take; rows are `{ thread, name, machine? }` |

A `capabilities` object: `steer`, `resume`, `fork` (booleans), `structured_output` (`native`, `prompted`), `usage` (`tokens`, `tokens+cost`, `none`), `presets`, `reasoning`, `handover` (`native`, `skill-dir`, `index`), `models` (`listed`, `free`), `placement` (`local`, `relay`), `message_on_argv: true` where the message is visible in the process list, `strict_schema: true` where `json_schema` is enforced as strict structured output (codex's `app-server`, `app-server-own` and `exec`), `account: true` where the sign-in is readable without a turn, and `live_reconfigure: true` where a model or reasoning change reaches the running conversation at its next turn.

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

The paths name files on that machine. `watch_command` is the device's own watch wrapped in the reach (`hc run --on <device> ...` or `ssh <device> ...`), so it runs from here.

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

A runner has no human to ask: every approval or question a harness raises (`command`, `file_change`, `permission`, `question`, `other`) is answered by the thread's preset and logged as a `notice` such as `declined command (read-only)`. `full-access` allows every kind but `question`, `accept-edits` allows `file_change`, `auto` and `read-only` decline. `thinking`, `usage` and `notice` events stay in `events.ndjson` and are not yielded. Without `replay`, `from_turn` or `from_seq`, a stream skips turns that had already ended. `eventLine(event)` renders the one-line form `watch` prints. Tools `omo` threads refuse `events()` with `unsupported`.

## 8. Files on disk

```text
<state_dir>/
  idempotency/<hash>.json              one per idempotency key
  remotes/<pointer id>.json            device and tools threads this machine created
  lineage/<id>.json                    the thread a session or remote id ran as (never removed)
  fleet/machines.json                  machines that answered a fleet read
  threads/<thread id>/
    thread.json                        the record: harness, driver pin, surface, cwd, model, preset,
                                       binary, and origin, who created it (surface and origin
                                       written once)
    session.json                       the harness's session id (and file), written by the runner
    context.txt                        the handover text of an index or native harness
    schema.json                        json_schema, when given
    events.ndjson                      every event with seq, one JSON object per line
    runner.log                         the runner's stderr
    handover/                          agy only: pointer skills and the rule file
    rpc/                               logs of conversation children
    closing/                           the close guard
    turns/t0001/
      request.json  claim.json  result.json  raw.ndjson  stderr.log
      interrupt.json  steer.json  steer-state.json  receipt.json  dispatch.json
```

`request.json` holds the message. `result.json` appears when the turn ends. One runner process per thread takes queued turns in order and exits when the queue is empty; it is detached from the process that started it.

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
| `OMO_HARNESS_MACHINE` | Set by the runner for every child: the machine id. Read as this machine's id in node ids; default the short host name, lowercased |
| `OMO_HARNESS_SERVE_TOKEN` | The bearer token `cli.ts serve` requires; needed to bind off the loopback |

Every child gets the client's environment minus an empty or missing `SSL_CERT_FILE` or `SSL_CERT_DIR`. The `omo` and `omo-compatible` children also lose `PI_*`, `SENPI_*` and `OMO_*`. After that scrub every child is given `OMO_HARNESS_THREAD` and `OMO_HARNESS_MACHINE`.

## 10. Limits

- A message is at most 32768 bytes. Put a long text in a file and name the file.
- `wait_ms` is at most 600000; `max_bytes` at most 1048576.
- A remote call times out after 120 s, a fleet read of one machine after 20 s; a device name is letters, digits, `.`, `_` and `-`.
- An origin keeps at most 32 ancestors.
- No harness forks a thread.

### Reusing a read or send result

On success, `thread_read` and `thread_send` return `address`, a complete `<machine>/<whole-thread-id>` suitable as the next call's `thread`. This also applies to keyed send replays. On a reach, `device` still names the actual transport destination (for example `coord[CLI]`); it need not be the machine spelling in `address`. Sending to a fleet ID such as `coordinator/<uuid>` returns that same address. A bare selector returns the resolved thread's address, not its title or prefix. A bound tools result uses the stable relay device and session ID. The existing `thread`, `device` and `turn_id` fields keep their meanings: a thread-tools result still returns the receiver's thread ID in `thread`, and only `address` adds its machine. A thread-tools `monitor.target` is that address, so it can be watched from another machine.

An optional `tools.callById({ op, device, thread, ...params })` handles a relay operation only if the receiver can bind that whole ID (and any named `turn_id`) atomically. Do not implement it by looking up a title and invoking a second resolving API. Without that capability, a qualified relay operation, a read included, is refused before dispatch (`identity_unbound`, or `session_only` for a named interrupt).
