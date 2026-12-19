# The fleet view

One picture of every harness thread on every reachable machine: which harness and model runs it, on which machine, since when, and who started it. The same rows reach the SDK, the CLI and a read-only HTTP API. The view never carries a message, a response or a transcript item; it carries timing, counts, cost and lineage.

## 1. Who created a thread

Every thread created by this SDK records its `origin` once, in `thread.json`, when it is created. Renaming it, changing its model or reasoning, and closing it never touch it.

Who the creator is, first match wins:

| Kind | When | `by.id` |
|---|---|---|
| `harness_thread` | `OMO_HARNESS_THREAD` is set: the caller runs inside a harness thread | `<machine>/<thread>`, the machine from `OMO_HARNESS_MACHINE` |
| `omo_session` | `PI_SESSION_ID` is set | `session:<id>`, with `session_file` from `PI_SESSION_FILE` |
| `terminal` | `HC_TERMINAL_ID` is set | `terminal:<id>@<machine>` |
| `process` | none of these | `process:<parent pid>@<machine>`, with `pid`, `ppid` and `command` |
| `legacy` | never written: derived for a thread created before origins were recorded | `session:<parent_thread>`, else the thread itself |

A thread created by a `process` is a root: it has no `parent` and its `root` is its own node id. Every other thread's `parent` is the creator's id. When the creator is a harness thread whose record lives in the same state folder, the chain continues through it: `ancestors` is that thread's ancestors plus that thread, and `root` is that thread's root. Otherwise the chain starts at the creator.

A create on another machine works the creator out on the calling machine (the device cannot see the caller's environment) and hands it over as the `origin` parameter of `thread_create`. Its `via` names the caller's transport, `hc` or `ssh`, and `ssh` on a caller that has neither, never the route that carried the create (`references/link.md` section 5). A device whose skill predates origins refuses the parameter, and the create is repeated without it.

### Sessions and lineage aliases

A thread that runs under another id leaves an alias at create time in `<state>/lineage/<id>.json`, `{ node, origin, recorded_at }`: a thread of the caller's thread tools under its thread id (which is its omo session id), a device thread under its thread id, and a local thread under its harness session id once the runner learns it. Aliases are written once and never removed, not by `thread_close` and not with a pointer.

An omo session cannot be handed `OMO_HARNESS_THREAD`, so a thread created inside one names `session:<id>` as its creator. When a snapshot is assembled, a parent `session:<id>` (or a bare thread id) resolves to the thread an alias any machine reported for it names; the alias is authoritative. Only without an alias does it resolve to the live node whose `thread` or `session_id` is that id. A thread known only by its alias is followed up through its own recorded parent, alias by alias. The node's view then takes the resolved id as `parent`, the resolved thread's chain plus that thread as `ancestors` (at most 32, the newest kept, `truncated: true` when cut) and its `root`. The stored `origin` stays as written.

### Child identity

The runner sets two variables for every harness child, after the driver's own scrub, so an `omo` or `omo-compatible` child keeps them too:

| Variable | Value |
|---|---|
| `OMO_HARNESS_THREAD` | The child's own thread id |
| `OMO_HARNESS_MACHINE` | The machine id of the runner |

A child that creates a thread of its own, through this SDK on any machine, is therefore recorded as that thread's parent.

### Machine id and node id

Use the complete `nodes[].id` from `fleet --json` as `thread` for `thread_read` and `thread_send`. A machine ID is the normalized `OMO_HARNESS_MACHINE` or whole hostname (lowercase, without a final `.local`); an internal dot is retained. A name longer than 63 characters, the most an address carries, keeps its first 54 characters and ends in `-` and 8 hex digits of its SHA-256 (`references/link.md` section 7). A skill from before that rule cut such a name to its first 63 characters, and that ID still names the machine: an address with it reaches the machine, a parent recorded with it is that machine's node of the same thread, and a node an older skill reports under it counts on the machine's row.

For a process thread and a CLI-controlled `omo` thread, the fleet address is `<controller-machine>/<harness-UUID>`. Both select the record and turn history on the controller. For the latter, `machine` identifies the execution device and `session_id` identifies the upstream OmO session. `<relay-device-ID>/<session_id>` addresses that session **directly** with a receiver-bound tools port; `<relay-device-ID>/<controller-harness-UUID>` is not its address. A direct session write is not a new controller turn. For a thread opened through `connect({ tools })`, the fleet address uses the original receiver's device ID and whole thread ID, not a placement label that may have moved.

### `Origin`

| Field | |
|---|---|
| `by` | The `Creator`: `kind`, `id`, `machine`, and `harness?`, `session_file?`, `pid?`, `ppid?`, `command?` |
| `parent?` | The creator's id; absent for a root |
| `root` | The id at the top of the chain |
| `ancestors` | Ids from the oldest to the parent, at most 32, the newest kept |
| `truncated` | True when older ancestors were cut |
| `via` | `local` for a create on this machine, `relay` through the account relay, `tools` through the caller's thread tools; for a create on another machine, the caller's transport, `hc` or `ssh` (`ssh` on a caller that has neither), whatever route carried it |
| `recorded_at` | When the create recorded it |

## 2. A fleet row

### `FleetNode`

| Field | |
|---|---|
| `id` | `<machine that keeps the record>/<thread>` |
| `machine` | Where the harness runs: for a relay thread the device it reaches |
| `controller?` | The machine that keeps the record and runs the controller, when it is not `machine` |
| `thread` | The thread id |
| `name`, `alias?`, `harness`, `model`, `reasoning?` | As the thread view has them; `model` is `null` when the row's source cannot tell |
| `cwd`, `workspace` | Where it runs (`null` when unknown) and which workspace created it |
| `status` | `running`, `idle`, `archived`; for a thread-tools thread also `inactive` (its listing's `state` is `inactive`: resumable, nothing running) and `unknown` (neither thread tools nor the account relay answered about it) |
| `freshness` | `live` (read just now), `cached` (last known: a thread-tools thread, or a machine that stopped answering in a stream) |
| `created_at`, `age_s` | When the thread was created and how long ago |
| `updated_at` | The record's last change |
| `current?` | The running turn, else the first queued one |
| `last?` | The newest turn with a result |
| `turns`, `queued` | How many turns, how many waiting; `null` for a thread-tools thread |
| `cost_usd`, `tokens` | Summed over every turn's result; `null` for a thread-tools thread |
| `watched` | How many live processes follow the thread's events right now (`cli.ts watch`, `watch --all`, an SDK `events()` or `subscribe()` stream). Each holds a marker naming its pid and start in the state folder's `watchers/<thread>/` (never in the thread's own folder, which a reader does not write) and drops it when it ends, on SIGTERM or SIGINT, or on exit; a killed watcher's marker is not counted (its pid is gone or runs another process) and is removed by the next read. `0` on a running thread means nobody is watching it. `null` for a thread-tools thread and for a row from a device whose skill predates the field |
| `runner?` | `{ pid?, live }` of the newest runner lock |
| `origin` | As stored, section 1 |
| `parent?`, `ancestors`, `truncated`, `root` | The chain as the snapshot resolves it: sessions resolved to the threads they ran in |
| `children` | Node ids this node created, filled when the snapshot is assembled |
| `session_id?` | The harness's session id |
| `writes?` | The resources the thread was created to write (`thread_create` `writes`), as stored; absent when it named none |
| `transport` | `local`, `relay` (the controller is here, the session on `machine`), `reach` or `tools` |

### `FleetTurn`

`turn_id`, `status`, `started_at` (the claim time, else the request time), `ended_at?`, `running_for_s?` (only while running), `duration_s?`, `cost_usd?` and `summary?` (only when the sender gave one).

### `FleetMachine`

`machine`, `freshness` (`live`, `cached` or `unreachable`), `as_of`, `nodes` (how many nodes in the snapshot have it as their home: the controller of a relay thread, else its machine, compared by machine id so a node under another spelling of the machine counts on its row), `error?`, `skill_head?` (the skill's short commit on that machine) and `sources?` (for a machine a roster read found, which rosters list it: `roster` for herdr-core, `relay` for the account relay, or both when one row stands for both). An unreachable machine stays listed with its error: `device_unavailable: ...` for a machine that did not answer in time, `skill_outdated: ...` for one whose skill has no fleet call yet (install it there).

### `FleetSnapshot`

`as_of`, `machines`, `nodes` (oldest first), `roots` (nodes with no parent) and `external`: one `FleetExternal` (`id`, `kind`, `machine`, `children`) per creator that is not a node, such as an omo session, a terminal or a harness thread that is gone or archived.

## 3. Calls

```js
const snapshot = await harness.fleet()                              // every reachable machine
await harness.fleet({ machines: "local" })                          // this machine only
await harness.fleet({ machines: ["build-box"], include_archived: true, timeout_ms: 5000 })
await harness.device("build-box").call("fleet_local", {})           // one machine's own rows
```

- `fleet({ machines?, include_archived?, timeout_ms? })` answers a `FleetSnapshot`. `machines` is `"all"`, `"local"`, or a list of names (`local` or this machine's id names this machine). Machines are asked at once; each has `timeout_ms` (default 20000) to answer. One machine failing never fails the call.
- `"all"` (the default) lists this machine, every roster row whatever its state, every device this machine created threads on, and every machine that answered a fleet read before (kept in `<state>/fleet/machines.json`, a list of `{ machine, last_ok_at, last_seen_state }`). A device known only through a thread-tools pointer is a `cached` row with `error: "tools_only"`. The roster read has the same `timeout_ms` as a device. One machine is one row: every name (roster, relay, pointer, memory) is compared by its machine id, the rule of `OMO_HARNESS_MACHINE`'s default (whole, lowercased, without a final `.local`), and a relay label that names a host (`omo CLI on <host>.local`) by that host, so `Build-Box` and `omo CLI on build-box.local` join the roster's `build-box`, and a name that is this machine's id adds no row. The first source to name a machine keeps its row. A relay device that matches no roster machine is a row of its own, under its plain name when the relay has one. A roster row that is not `connected` is not asked: its row is `unreachable` with `error: "roster:<state>"`, or `cached` with `error: "relay_only"` when the relay lists that machine online. A device only the account relay lists is asked under ssh, and under herdr-core is a `cached` row with `error: "relay_only"`. When the herdr-core roster cannot be read, a machine known only from an earlier answer is `unreachable` with `error: "roster_unavailable"`.
- `device(name).call("fleet_local", { include_archived? })`, the internal call `fleet()` reads each machine with, answers `{ machine, as_of, nodes, aliases, skill_head?, error? }`: that machine's threads of every workspace, its thread-tools threads and its lineage aliases. A thread record that cannot be read is skipped and named in `error`. A thread-tools thread takes its live status and model from `tools.thread_list` on a client connected with thread tools, and on any other client from the account relay's `omo thread list --all-scope --json` (every state), as the `omo` harness reads the relay. A thread the listing shows `inactive` (resumable, no live runtime) is `inactive`, which the CLI tree prints as `inactive  stopped`; one it shows closed, or no longer lists, is `archived`. Only when neither answers is it `unknown` and `cached`, and the CLI prints `?` for what is unknown. The fleet view writes no pointer from what it reads; `thread_list` on a client without thread tools does not ask the relay and lists a tools thread as its pointer has it, with `stale: true`.
- In this process `fleet()` also takes `now` and `timer` (`(machine, ms) => AbortSignal`, the deadline of one read), which a test injects; neither crosses the wire.
- `fleet_events({ ...fleet params, local_interval_ms?, device_interval_ms?, signal?, clock? })` is an async iterator of `FleetEvent`s; it throws `invalid_arguments` for a bad parameter.

### `FleetEvent`

Every event has `seq` (1, 2, 3, ... with no gap a consumer could miss unnoticed) and `at`.

| `kind` | Fields |
|---|---|
| `snapshot` | `snapshot`: always the first event |
| `upsert` | `node`: a new node, or one whose fields changed |
| `remove` | `id`: a node that is gone |
| `machine` | `machine`: a machine row whose freshness, error or skill revision changed |
| `resync` | `snapshot`: sent instead of the backlog to a consumer more than 64 events behind |

This machine is read every `local_interval_ms` (default 2000) and the devices every `device_interval_ms` (default 10000). Time alone never makes an `upsert`: compute `age_s` and `running_for_s` from `created_at` and `current.started_at`. A machine that stops answering keeps its last nodes, marked `cached`, beside its `machine` event. Abort `signal`, or leave the loop, to end the stream.

## 4. CLI

```sh
bun scripts/cli.ts fleet                          # the tree
bun scripts/cli.ts fleet --json                   # the snapshot
bun scripts/cli.ts fleet --local --archived
bun scripts/cli.ts fleet --machines build-box,local
bun scripts/cli.ts fleet --watch                  # draw again on every change
bun scripts/cli.ts fleet --watch --json           # one FleetEvent per line
bun scripts/cli.ts call fleet <<< '{"machines":"local"}'
bun scripts/cli.ts call fleet_local --device build-box <<< '{}'
```

The tree prints one line per machine, then each outside creator with the nodes it created and each root with its own, indented with `├─ `, `└─ ` and `│  `:

```text
build-box  live  2 threads
session:0d1c (omo_session)  @build-box
└─ 3f9e21aa review  claude/opus:high  running  running for 12m03s  age 3h04m  last success 45s $0.12
   └─ 77c0b1de tests  codex/gpt  idle  idle  age 2d05h  @gpu-box
```

A node line shows the id tail, name, harness, model and reasoning, status, how long the current turn has run (`running` without timing, `?` when unknown), age, the last turn, and the machine where it differs from the machine of the line it hangs under. An outside creator's line names its machine, and a root line always names its own. An unknown model prints `?`. Durations read `45s`, `12m03s`, `3h04m`, `2d05h`. `--watch` ends on SIGINT or SIGTERM and stops its device reads.

## 5. HTTP

```sh
bun scripts/cli.ts serve                 # {"listening":"http://127.0.0.1:7787"}
bun scripts/cli.ts serve --port 0        # a free port
curl -s http://127.0.0.1:7787/v1/fleet?machines=local
curl -N -s http://127.0.0.1:7787/v1/fleet/events
```

| Route | Answers |
|---|---|
| `GET /v1/fleet` | The snapshot as `{ kind: "ok", ... }`. Query `machines=all`, `local` or `a,b`, and `archived=1` |
| `GET /v1/fleet/events` | `text/event-stream`: each event as `id: <seq>`, `event: <kind>`, `data: <json>`; a `: keepalive` comment after 15 s without an event. Events are read only as fast as the client takes them, so a client that falls 64 events behind gets one `resync`. Same query |
| `GET /v1/nodes/<machine>/<thread>` | One node as the whole snapshot shows it (children on other machines included), or 404 `{ kind: "error", error: { code: "not_found", ... } }` |
| `GET /v1/health` | `{ ok: true, machine, skill_head? }` |

Errors use the SDK's error shape. Any other method answers 405.

Security defaults:

- It binds `127.0.0.1` by default. A host other than `127.0.0.1`, `::1` or `localhost` is refused (exit 2) unless `OMO_HARNESS_SERVE_TOKEN` is set to a non-blank value.
- With `OMO_HARNESS_SERVE_TOKEN` set, every request needs `Authorization: Bearer <token>`; without it the answer is 401. The comparison takes the same time for any guess.
- `Access-Control-Allow-Origin` is sent only to a page on `http(s)://localhost[:port]` or `127.0.0.1[:port]`.
- No route changes anything, and no answer carries message or response text. A device's rows are rebuilt field by field from this shape, and anything else it sends is dropped.
