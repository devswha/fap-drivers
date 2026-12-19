# The fap-drivers SDK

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

Bun 1.5.0 or newer runs the sources directly and the SDK has no runtime dependency.

### Attachments

`thread_create` and `thread_send` take `attachments`: 1 to 20 absolute paths of regular files on the machine that runs the thread, checked there. Each becomes a `resource_link` block after the text (`uri` its `file://` URL, `name` its basename, `mime_type` by extension, `application/octet-stream` when unknown), so they need `prompt`, `message` or `content` beside them. A relative path, a missing file or more than 20 is refused `invalid_arguments`. What a harness does with a link is its driver's: Codex app-server sends video through Video Understanding, images as `localImage` and audio as `localAudio` (`references/harnesses.md`).

```js
const { connect, harness, brief, REPORT_SCHEMA, parseReport, eventLine, LEVELS, PRESETS } =
  await import(`${process.env.HOME}/.agents/skills/fap-drivers/scripts/sdk.ts`)
```

`harness` is `connect()` made once at import. `connect(options)` makes another client:

| Option | Default | |
|---|---|---|
| `state_dir` | `$FAP_DRIVERS_STATE`, else `~/.local/state/fap-drivers` | Where threads are kept |
| `workspace` | `$FAP_DRIVERS_WORKSPACE`, then `$PI_SESSION_CWD`, then the current folder | New threads run here; only its threads are visible by default |
| `bins` | `{}` | A binary per harness id, ahead of what the driver finds on PATH |
| `skill_roots` | `$FAP_DRIVERS_SKILL_ROOTS` (path list), else omo's skill folders | Folders whose skills are handed over |
| `memory_root` | `$FAP_DRIVERS_MEMORY_ROOT`, else `~/.omo/memory/agents` | Where omo keeps per-project memory |
| `home` | the given env's `HOME`, else the user's home | |
| `env` | `process.env` | The environment every child of this client starts with; a name set to `""` where this process has a value reaches the child as an empty value, other empty values are dropped. A plain `env` value is hidden only as a whole (`<handed value>` in output, events, results and errors); values under 8 characters are refused (`env_value_too_short`). `SKILL.md`'s Credentials section has the details |
| `secrets` | none | Explicit secret env values handed to children alongside `env`, hidden piece by piece (raw, JSON-escaped, and ASCII-escaped) across output, events, results, errors, and publications; names in `env` cannot be repeated here (`env_secret_duplicate`), and any masked piece (ignoring a leading auth scheme) under 8 characters is refused (`secret_too_short_to_mask`) |
| `handed_env` | none | What a calling machine handed over; the device CLI sets it from `--envelope` so those values are compared and handed on as received |
| `tools` | none | The eval cell's `tool` object; with it, `omo` threads are created and driven through your thread tools |
| `pipes` | none | Pipe providers to other machines, asked first for each device; `references/link.md` section 5 |

A client has the thread calls of section 4, `here`, `device(name)`, `devices()`, `threadPort()`, `settings` (the resolved options) and `close()`, which stops this client's calls under way and its subscriptions on every route and lets its caller's route choices go (`references/link.md` section 3): a pipe another client of the same caller still rides goes on, and a later call chooses its route again.

It also has `call(op, params)`, which runs any call of section 11 by its name, and `subscribe(params)` and `watch_all(signal?)` (section 7). Beside `connect`, the module exports `op_list()`, every call with its `name`, `description`, input schema (`input`), `access`, `retry` and `internal`, from which the command line and the MCP server are built; and `host`, what this machine answers another machine with: `answer_call` (a call sent by `cli.ts call`, `forward` or `call-forwarded`), `sent_on_stdin` (whether such a call arrived the way another machine sends one, its JSON on stdin; any other `cli.ts call` reads stdin only for `-`), `events` and `poll` (a thread's events, as a stream or as short reads), `selector` (how such a stream names its thread), `identity` (the machine id and skill revision a health check reports) and `serve_link`, the far end of the pipe route, which `cli.ts link serve` runs. The faces read an answer they hold as unknown JSON and a flag of their command line with three more exports: `isRecord(value)` (an object that is not an array), `asText(value)` (a string, else `undefined`) and `option(args, name)` (the word after the flag `name`, else `undefined`). The ACP agent face (section 11) takes the Agent Client Protocol from one more export, `acp`: `readFrames(stream)` (one JSON-RPC frame per line), `openConnection({ frames, write, serve, notified })` (a peer that answers requests under an `AbortSignal` that `$/cancel_request` fires, and sends its own), `ERRORS` and `RpcRefusal` (the codes ACP gives a meaning, and an error answered with one), `toAcp` and `toFap` (camelCase field names there, snake_case here, `_meta` and a tool's raw input and output left as they are), and `newUnfolding(version)` and `unfoldEvent(event, turn, unfolding)` (an event of the entity vocabulary as the `session/update` objects it goes out as on `v1` or `v2`).

## 2. Results and error codes

```ts
{ kind: "ok", ...fields }
{ kind: "error", error: { code, message, next_action?, details? } }
```

A call throws only for a corrupt state file or a bug. `events()` is the exception: it throws the refusal when the thread cannot be found or followed.

| Code | Meaning |
|---|---|
| `invalid_arguments` | A parameter is missing, mistyped or unknown; `thread_create` with `device` is refused here |
| `not_found`, `ambiguous_target`, `scope_denied` | The `thread` value matched nothing, several threads, or another workspace's thread; or no machine has the device name (`details.reason: "device_unknown"`) |
| `alias_taken`, `name_conflict` | A live thread already holds that alias or name |
| `model_not_found`, `model_ambiguous`, `thinking_level_unsupported` | Model resolution failed |
| `message_too_large` | A message whose text is over 32768 bytes, a content block over 5 MiB decoded, or content over 20 MiB in all |
| `cursor_stale` | The cursor does not point into the transcript |
| `idempotency_conflict` | The key was used before with other arguments |
| `unsupported` | The harness lacks a preset, level, steer, fork, a model list or an event stream; or no `hc` or `ssh` to reach a machine |
| `closed` | The thread is closing or archived |
| `harness_unavailable` | The harness binary is not on that machine, or its model list failed |
| `device_unavailable` | Another machine, or the relay, did not answer. The thread or pointer is kept. One that was never reached says in `details.last_seen` when it last answered this caller, `null` for never |
| `expected_turn_mismatch` | `expected_turn_id` is not the running turn |
| `driver_changed` | An external driver file changed or vanished since the thread was created |
| `writes_held` | A live thread under the same state folder already writes a resource the create names in `writes`; `details` gives `held`, `holder` and `holders` (`{ thread, name, held }` each) |
| `already_answered` | `request_answer` named a request that is already resolved; `details.outcome` says how |
| `approval_unavailable` | `request_answer` named a request whose turn no runner holds any more, or the runner did not take the answer within 20 s |

An `unsupported` refusal names the harness, the wanted value and the `supported` list in `details`; for a content block, `kind: "content"` and the block type.

A call to another machine that fails on its way there says how far it got in `details.link` and why in `details.reason`; `references/link.md` section 6 lists each reason and what to do about it.

## 3. Addressing a thread

A `thread` parameter takes, on this machine: the id, the alias, the name, or 8 or more leading characters of the id. `<device>/<whole-id>` matches only that complete thread UUID, including when the machine is `local` or named by an older printed relay label. Qualified names, aliases and prefixes return `not_found` (`not_a_whole_id`) before contacting the machine. A peer without protocol 5 returns `unsupported/device_skill_outdated`; the call is not downgraded. A device thread's name or alias also works when no local thread holds it. By default a client sees threads of its own workspace; `all_scope: true` reaches the others.

## 4. Thread calls

A create with `prompt` or `content` reads the runner machine's `defaults.json` (see [machine defaults](../SKILL.md#pair-with-omo-skills)). `defaults: false` bypasses the file, including a malformed one. Thread views report the effective `skills`; thread and fleet views include `default_skills` and `preamble` only when applied. If the first turn never arrives or the harness loses its session, the runner replays the stored header without rereading the file.

Section 11 lists every parameter of every call as the registry declares it. This section says what the calls do with them.

### `thread_create(params)`

| Parameter | Default | |
|---|---|---|
| `harness` | required | A harness id from `harnesses()` |
| `prompt` | none | First message. Without it, or `content`, the thread waits for `thread_send` |
| `content` | none | The first message as content blocks instead of `prompt` (see `thread_send`). The surface chosen is one that takes every block's type |
| `name`, `alias` | `<harness>-<id tail>` | Unique among live threads. A `name` given here, like one from `thread_rename`, is told to a harness that keeps titles (an ACP agent's `session/set_title`, the T3 thread's title, the Codex thread's name on the app-server surfaces) |
| `cwd` | the workspace | Relative paths resolve against the workspace. Must be a folder on that machine |
| `model` | the driver's default | |
| `reasoning` | the harness's | One of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` the harness lists |
| `permission_preset` | `full-access` | `full-access`, `auto`, `accept-edits`, `read-only`, as the harness lists |
| `skills` | none | Handed-over skills the first turn must activate. Needs `prompt` or `content` |
| `handover` | `"all"` | `"all"`, `"none"` or `{ include, exclude, roots }`; ignored by `native` harnesses |
| `memory` | `"auto"` | `"auto"` or `{ dirs }` |
| `parent` | `"auto"` | `"auto"` (the calling omo session), `"none"`, or `{ thread, session_file?, origin? }` |
| `origin` | the caller | Who creates the thread (`references/fleet.md` section 1). Worked out from the caller's environment; a device create carries the calling machine's. Recorded once in `thread.json` |
| `add_dirs` | none | Extra folders, resolved against `cwd`. On the ACP wire they join the thread's root set (each resolved through its symlinks, as `fs` and `terminal` requests are — walked per segment from an open root fd via `openat` (`O_NOFOLLOW | O_DIRECTORY`), `mkdirat`, and `fchdir`, plus `F_GETPATH` on macOS where `openat2` is absent, with lowercase per-component checks on guarded paths for case-insensitive volumes), and every session open tells the agent that root set less `cwd` as `additionalDirectories`; a surface with `capabilities.add_dirs: false` refuses them `unsupported`, reason `add_dirs_unsupported` |
| `extra_args` | none | Appended to the harness argv for a flag the driver does not model |
| `json_schema` | none | Schema each turn's final answer must satisfy. On a `strict_schema` surface its root must be an object without `anyOf`, every object in it must set `additionalProperties: false` and list every property in `required`, and it may not use `allOf`, `not`, `dependentRequired`, `dependentSchemas`, `if`, `then` or `else`; otherwise create (and a send to a thread holding such a schema) is refused `invalid_arguments` with `details.path` and `details.needs`, and the schema is never rewritten |
| `idempotency_key` | none | A repeated create with the same key returns the first thread |
| `writes` | none | The resources only this thread writes: PR refs (`owner/repo#12`), branches, file paths. Compared as strings after trimming, dropping a leading `./` and trailing slashes; an empty one is refused `invalid_arguments`. Kept in `thread.json` and shown in the fleet row. While a live (running or idle) thread under the same state folder lists one of them, the create is refused `writes_held`; once that thread is closed the resource is free. Concurrent creates naming one resource are admitted one at a time through the writer ledger, so exactly one of them wins. A create on another machine is checked there, against that machine's threads; a create through thread tools is refused `unsupported` (`writes_unsupported`), since omo keeps that thread |
| `fork_from` | none | A thread of the same harness; the new thread continues a copy of its conversation on the same surface. `unsupported` when that surface has no `fork` |
| `surface` | the first usable | Run on this surface (an id from the row's `surfaces`); `unsupported` with every surface's reason when it cannot run here. Never changes afterwards |
| `requests` | `"preset"` | Who answers a request the harness raises (a permission, a question): `"preset"` answers it at once by the approval table below; `{ answer_ms }` (1 to 3600000) waits that long for `request_answer` before the preset answers, ending it `timed_out`; `"wait"` has no fallback, so the request waits for `request_answer` or the turn's end. Kept in `thread.json`. Only a harness whose driver raises requests through the kit's peer asks; the others answer by the preset as before |
| `session` | none | One of the agent's own sessions to continue as this thread (an ACP agent that loads or resumes sessions; any other surface is refused `unsupported`, reason `adopt_unsupported`; a session an open thread of the harness already holds is refused `invalid_arguments`, reason `session_held`). On ACP v1 it is loaded with `session/load`; on v2 it is resumed with `session/resume` and `replayFrom: { type: "start" }`. Saved as the thread's session; its first runner loads it, the history the agent replays reaches the event log as vocabulary 2 events ending with `replay_complete`, once. An agent that only resumes replays nothing, and `replay_complete` still closes the adoption. The history is told into the first turn, so a create without `prompt` writes nothing to the log until the first message; and a first runner that dies in the middle of the replay leaves part of the history, which the next runner, finding no `replay_complete`, replays whole again |
| `sender` | none | Who sends: the first message reaches the harness as `[sender] message`. A harness that lists `requires_sender` refuses a create without it (`sender_required`), and every later send must name one too (`thread_send`) |
| `client` | none | `{ name?, version?, capabilities? }`: the client creating the thread, as an ACP client describes itself. On the ACP wire the unstable display markers it lists (v1 `session.cursors`; v1 and v2 `session.promptSuggestions` and its kinds; v2 `session.commands` and `session.commands.skill`) are declared to the agent for this thread only, with its `_meta` at each path the host declares, those of what the host serves (`fs`, `terminal`, `auth`, `elicitation`) included; nothing else it lists is declared, and what the host serves depends on the thread's preset alone |
| `mcp_servers` | none | `[{ type?: "stdio", name, command, args?, env? } | { type: "http" \| "sse", name, url, headers? }]`: MCP servers the agent connects to, sent in every session open (`session/new`, `session/load`, `session/resume`, `session/fork`). Each `env` and `headers` entry is `{ name, value }`. A transport the surface's `capabilities.mcp` does not list is refused `unsupported` (each surface's reason `mcp_unsupported`); every v1 agent takes stdio, v2 says so with `session.mcp.stdio`. A stdio `command` must be an absolute path and two servers may not share a `name` (`invalid_arguments`). Every `env` and header value is a secret: it is taken out of the arguments before anything reads them and handed to the runner the way a value of `connect({ env })` is, never written to disk (`thread.json` holds `{ "$handed": name }` in its place), never in the runner's environment and so never in any child, check or terminal the agent asks the host to run (a terminal gets the runner's environment: what `connect({ env })` handed, nothing else), and masked in every event, result and error, each whitespace-separated part of 8 characters or more too (the token of `Bearer <token>`). A value shorter than 8 characters, or with a whitespace-separated part shorter than that, could not be hidden on its own wherever it is repeated, so it is refused `invalid_arguments`, reason `secret_too_short_to_mask`, naming its `server` and `name` (8 is the same floor the masker holds every handed value to). The one exemption: a header value's first word, when it is an HTTP authentication scheme (`Basic`, `Bearer`, `Digest`, `DPoP`, `HOBA`, `Mutual`, `Negotiate`, `NTLM`, `PrivateToken`, `SCRAM-SHA-1`, `SCRAM-SHA-256`, `vapid`, `AWS4-HMAC-SHA256`, `Token`, `Bot`, `ApiKey`, `Key`, any case) and a credential follows it; an env value has none. The same check applies to every value `thread_send({ thread, mcp_values })` hands again. A runner started later has none of them: `thread_send` hands them again with `mcp_values`, or it is refused (below). Not taken by a create on another machine or through the caller's thread tools (`unsupported`, reason `mcp_unsupported`). A fork (`fork_from`) opens its copy with its own `mcp_servers`, `system_prompt` and `add_dirs` and inherits none of the source's: a fork that wants the source's servers names them again, with their values |
| `system_prompt` | none | A text, or `{ text, mode? }` with `mode` `append` (the default) or `override`: instructions the agent combines with its own, sent in every session open as ACP's `systemPrompt`. A mode the surface's `capabilities.system_prompt` does not list is refused `unsupported` (reason `system_prompt_unsupported`). Kept in `thread.json` |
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

A thread view holds `thread`, `name`, `alias?`, `harness`, `surface?` (absent on threads created before surfaces), `status` (`running`, `idle`, `archived`), `cwd`, `model`, `reasoning?`, `permission_preset`, `requests?`, `parent_thread?`, `origin?`, `handed_skills`, `memory_dirs`, `session_id?`, `terminal_ref?`, `turns`, `queued`, `last_turn?`, `created_at`, `updated_at`.

On `thread_read` and `thread_list`, a terminal bridge can report `terminal_ref` for the live agent
on the answering host. Its shape follows [the proposed FAP extension](https://github.com/sisyphuslabs/fap/pull/32).

```json
{"provider":"herdr-core","terminal_id":"t7","instance_id":"01900000-0000-7000-8000-000000000001","ownership":"owned"}
```

Recheck the host, terminal address and matching hc labels (`fap.thread` is the full thread ID,
`fap.instance` is the instance ID) before showing it. The reference grants no control. The
bridge keeps its own creation receipt and never adopts a terminal by name. A lost receipt or
a terminal from before this change requires a person to inspect the terminal in hc. Read and
list omit the reference for closed threads, missing or finished terminals, and when the local
socket cannot confirm the labels. The runner's own terminal and the agent's `session_id` are
separate from this reference.

### `thread_send({ thread, message?, content?, delivery?, expected_turn_id?, summary?, sender?, idempotency_key?, mcp_values?, all_scope? })`

Starts a turn on an idle thread. On a thread whose turn is running, `delivery` decides: `auto` (the default) steers the running turn where the harness lists `steer: true` and queues the message as its own turn behind it otherwise, `follow_up` always queues it with its own `turn_id`, and `steer` steers.

A thread created with `mcp_servers` holding `env` or header values: a send that a runner already holding them serves runs as any other; otherwise the send must hand them again as `mcp_values: [{ server, name, value }]` (the server's `name` and the pair's `name`, as given at create), or it is refused `unsupported`, reason `env_not_applied`, naming each missing `server/name`, before anything is queued. A value naming no server pair of the thread is `invalid_arguments` (reason `mcp_value_unknown`). The values are kept and masked as at create. A runner holds them only while it works the thread: once the thread is idle, the next send hands them again. A forwarded send to another machine does not carry them.

- `steer` on a harness without steer: `unsupported`, `next_action` says to send `follow_up` or interrupt first.
- `steer` with no running turn: queued as a follow-up.
- `sender`: the message, steer or follow-up reaches the harness as `[sender] message`, once. A harness that lists `requires_sender` refuses a send without it, `invalid_arguments` with reason `sender_required`; a sender holding `]` or a line break is `sender_invalid`.
- `steer` that a runner has not settled within 10 s: `{ thread, delivery: "steer", status: "pending", receipt_path }`; its receipt appears at that path.
- `steer` the runner could not offer: `{ thread, delivery: "steer", status: "failed", reason, receipt_path }`.
- A thread on a surface that attaches to a shared server (`shared_server`) refuses a client made with `connect({ env })`: `unsupported` with reason `env_not_shared`, before anything is queued. Send from a client made without `env`. `thread_interrupt` with no runner alive is refused the same way.

Otherwise the answer is a receipt (section 6).

**Content blocks.** `content` sends the message as a list of blocks instead of `message`; a call passes one of the two. A block is one of:

| `type` | Fields |
|---|---|
| `text` | `text` |
| `image` | `data` (base64), `mime_type`, `uri?` |
| `audio` | `data` (base64), `mime_type` |
| `resource_link` | `uri`, `name`, `mime_type?`, `size?`, `title?`, `description?` |
| `resource` | `resource`: `{ uri, mime_type?, text }` or `{ uri, mime_type?, blob }` (base64) |

Every block may carry `annotations` and `_meta`, kept as given; a block of another `type` is kept whole. Every surface takes `text` and `resource_link`; any other type only a surface whose `capabilities.content` lists it, and an extension block, whose `type` begins with `_` (ACP reserves those for an implementation's own blocks), also a surface that lists `other` (`acp-v2`), which hands it over as written and leaves its check to the agent: a refusal by the agent ends the turn `error`, naming the extension types the prompt held; the call is otherwise `unsupported` before anything is queued. A harness that reads only text gets the text blocks and the links' `uri`s, apart, as its message. A block is at most 5 MiB decoded and the content 20 MiB in all; over that the call is `message_too_large` with `details.index`, `bytes` and `limit`: put the file on the thread's machine and send a `resource_link` naming it. The text the blocks give keeps the 32768-byte message limit.

`idempotency_key` makes a retry safe: a send repeated with the same key and the same arguments, after the first one returned or its process died, answers the first send's turn; with other arguments it is `idempotency_conflict`. Two sends with one key in flight at the same moment are not merged, so retry only after the first call has ended.

### `thread_read({ thread, cursor?, max_bytes?, wait_ms?, all_scope?, limit?, view? })`

Answers `{ state, thread, items, has_more, truncated, next_cursor?, turn?, wait?, requests }`, as omo's thread contract reads (`state` is the thread's `running`, `idle` or `archived`).

- `requests`: the requests the harness waits on, oldest first: `{ request_id, turn_id, at, request_kind, approval_kind?, title, description?, subject?, options?, schema?, url?, blocking, deadline?, fallback?, unshowable? }`. Each option is `{ option_id, name, option_kind }`; answer one with `request_answer`. A device from before requests answers `[]`.

- `items`: transcript entries `{ seq, turn_id, role: "user" | "assistant" | "tool", content, name?, text }`, the newest `limit` (1 to 200, default 60) that fit `max_bytes` (default 131072, at most 1048576). `has_more` says older ones stay unread, and `next_cursor` pages toward them; `truncated` is kept equal to `has_more`.
- `view`: `messages` (default) gives a tool item one line naming the tool as its `text`; `full` keeps it whole.
- A name no call declares is refused as `invalid_arguments` with `details.corrected_call`, the call with the name omo's contract spells it by (`max_items` becomes `limit`).
- `turn`: the newest turn: `turn_id`, `status`, `result_path`, `events_path`, `summary?`, `response?`, `error?`, `error_kind?` (what kind of failure an `error` turn was where the host knows, such as `acp_version_changed`), `structured_output?`, `structured_error?`, `usage?`, `cost_usd?`, `duration_seconds?`, `failures?`, `checks?` (the runner's check receipts, `thread_create` above). A device turn has `remote_result_path` and `remote_events_path` instead of the two paths.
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
| `request_answer({ thread, request_id, option_id?, answer?, comment?, all_scope? })` | `{ thread, request_id, outcome: "answered" }`. Answers a pending request of the running turn: `option_id` for a request with options, `answer` (any JSON) for one without; `comment` is handed over beside it. The runner takes the first valid answer, which the harness reads; a later one is `already_answered`, one naming no option of the request is `invalid_arguments`, an unknown `request_id` is `not_found`, and a request whose turn no runner holds is `approval_unavailable`. An option whose `option_kind` starts with `allow` is `scope_denied` (reason `preset_ceiling`) unless this host's `preset_ceiling` allows the request's `approval_kind`; a decline, and the answer to a `question`, always pass. A device thread is answered on its machine; an omo thread of the thread tools answers `unsupported` with reason `requests_unsupported` |
| `entity_cancel({ thread, entity, entity_id, all_scope? })` | `{ thread, entity, entity_id, cancelled: true }`. Stops one `tool_call`, `terminal` or `subagent` (named by the child's thread id) of the running turn, which goes on. On the ACP wire the runner sends `tool_call/cancel` or `terminal/cancel` for an entity the agent marked `capabilities.cancel`, and `session/cancel` on the child's session for a subagent while it offers `capabilities.cancel`; one it did not mark is `unsupported` (reason `entity_uncancellable`), one it never named `not_found` (`entity_unknown`), and a thread with no running turn `not_found` (`no_running_turn`). An omo thread of the thread tools answers `unsupported` with reason `entities_unsupported` |
| `thread_close({ thread, force?, graceful?, wait_ms? })` | `{ thread, closed, reason, canceled_turns? }`; `reason` is `closed`, `already_closed` or `turn_running`. `force` stops and drops open turns; `graceful` waits up to `wait_ms` (default 30000) first. Removes the handover folder and context text, keeps the transcript |
| `thread_rename({ thread, name?, alias? })` | `{ thread }` |
| `thread_set_model({ thread, model, provider? })` | `{ thread }`; `provider` joins as `provider/model` |
| `thread_set_reasoning({ thread, level, scope? })` | `{ thread }`; `scope: "turn"` is refused |
| `thread_config_get({ thread, all_scope? })` | `{ thread, options, held }`: the agent's own config options as its newest `config` event reported them (an ACP agent reports them when its session opens and whenever one changes), each `{ id, name, category?, type, current_value, options? }`, with the values the thread holds in `held`: every new agent process is handed them when its session opens, whether or not the agent already reports holding them. A thread whose agent reported none is refused `unsupported`, reason `config_unknown` |
| `thread_config_set({ thread, config_id, value, all_scope? })` | The same answer. `value` is one of the option's value ids, `true`/`false` for a boolean option, or `null` to release a held value back to the agent's own choice; anything else is refused `invalid_arguments`. Stored on the thread (`held`) and applied from the next turn, as a model change is, and by every agent process after it; `options` shows what the agent last reported holding. Setting a value the agent already holds keeps it held, so an agent that opens a fresh session per process is handed it too. A value the agent refuses is not applied: that turn carries a `notice` and runs, and the value stays held and is tried again at each new runner until it is set anew or released with `null`. Passing `value: null` removes the option from `held` (whether set here or by `thread_create({ config })`), stops retrying a refused value, and is a no-op when that option is not held (unknown unheld options are refused `invalid_arguments`); an agent with modes and no `mode` option takes `mode` as its mode. `thread_create({ config })` gives the values to start with |
| `sessions({ harness, cwd?, cursor? })` | `{ harness, surface, sessions: [{ session_id, cwd, title?, updated_at?, _meta? }], next_cursor? }`: the agent's own sessions in `cwd` (default: the workspace) on that machine, a page at a time, from the first usable surface that lists them. `unsupported` when the agent does not advertise a list |
| `session_delete({ harness, session_id })` | Needs `full` access: it removes a session the agent kept, whoever made it, and cannot be undone. `{ harness, surface, session_id, deleted: true }`; `unsupported` when the agent does not advertise deletion |
| `account_login({ harness, method_id? })` | Signs the harness in on that machine by one of its sign-in methods (`harnesses()` lists them under a surface's `acp.auth_methods`; default the first). A method the agent runs answers `{ harness, surface, method_type: "agent", method_id, signed_in: true }`. A method a person runs in a terminal runs nothing and answers `{ method_type: "terminal", method_id, argv, env, flagged? }`, `flagged` naming each environment name the host knows to change program lookup or loading (a name not flagged is not thereby safe). A turn whose agent wants a sign-in ends `error` with `error_kind: "auth_required"` |
| `account_logout({ harness })` | `{ harness, surface, signed_out: true }`; `unsupported` when the agent does not advertise a sign-out |
| `models({ harness, refresh? })` | `{ harness, default?, models: [{ id, label }] }`, read from the first usable surface that can list models. A harness with none answers `unsupported` with reason `models_unlisted` and takes any name |
| `events({ thread, replay?, until_idle?, from_turn?, from_seq?, all_scope?, signal? })` | An async iterator of events (section 7). `signal`, an `AbortSignal`, is the consumer's and no parameter of the call: when it fires the stream ends, and a `next()` still waiting resolves done, which `return()` on the iterator cannot do while that `next()` waits |

## 5. Machine calls

| Call | Answers |
|---|---|
| `fap.devices()` | `{ transport, devices: [{ name, state, local, relay, route? }], relay_error?, reach_error? }`. `local` is this machine. `transport` is `hc` or `ssh`; under ssh only `local` and the relay's devices are listed, and any host you can log in to works. `route` is the route this caller chose to the machine, as its link record keeps it (`references/link.md` section 7): `{ kind: "pipe" \| "exec", via, reason?: "old_skill", at }`, where `exec` with `old_skill` says the skill there has no `link serve`, so calls take the per-call route. It is absent for `local`, for a machine this caller has not called yet, for one reached over herdr-core with no pipe to hold (no choice is recorded there), for a relay device whose name the reach does not take, and under `FAP_DRIVERS_LINK=exec`. `relay_error` and `reach_error` say why the relay's or herdr-core's list could not be read |
| `fap.device(name)` | A client whose calls run on that machine: `harnesses`, `models`, `thread_*`, `events`, `install`, `call`, and `name`. `device("local")` is `here` |
| `fap.fleet({ machines?, include_archived?, timeout_ms? })` | A `FleetSnapshot` of every reachable machine: `{ as_of, machines, nodes, roots, external }`. A machine that fails or does not answer within `timeout_ms` (default 20000) is a row `unreachable` with its error. See `references/fleet.md` |
| `fap.fleet_events(params)` | An async iterator of `FleetEvent`s: a snapshot first, then `upsert`, `remove`, `machine`, and `resync` for a consumer that fell behind |
| `device(name).call("fleet_local", { include_archived? })` | `{ machine, as_of, nodes, skill_head?, error? }`: that machine's own threads as fleet rows, every workspace. `fleet_local` is internal, so no client has a method for it |
| `device(name).harnesses({ account?, refresh? })` | `{ device, harnesses, rejected, reach_error?, relay_error? }`. A surface that is not available says why in `reason` and what to do in `next_action`, an instruction, never the agent's raw error. A surface whose agent failed its probe has `reason: "probe_failed"` and `probe_error`, the agent's own last stderr lines with colour codes removed; its `next_action` says to fix what `probe_error` names and call `harnesses({ refresh: true })`, or for a known error (OpenCode's "Database is not empty") the specific fix. A failed probe is never kept, so the next listing asks again. A row: `id`, `label`, `origin` (`builtin` or `external`), `capabilities`, `default_model?`, `binary`, `version`, `available`, `route` (`local`, `reach`, `relay`), `surfaces` and, with `account: true`, `account` (`{ signed_in, kind?, detail? }`, read without a turn from the first available surface whose `capabilities.account` is true; an ACP agent is asked `auth/status` only when it advertises `auth.status`, and only its state is answered (`authenticated` and `not_required` are signed in, `not_required` with `kind: "not_required"`; any state ACP does not name is `signed_in: false` with a `detail`), never its account list; a surface that cannot read it gives no `account`). `surfaces` lists, in the order a create tries them, `{ id, label, available, reason?, next_action?, capabilities, binary?, version?, acp? }`; a surface that asks its agent what it offers (an ACP agent, `references/fap.md` section 4c) reports those capabilities, keeps the answer per binary until `refresh: true`, and for ACP adds `acp`: `{ version, granted, surface_version, agent?, auth_methods, initialize }`, `granted` naming each FAP capability the wire maps (`src/wire/acp/capabilities.ts`) and whether the agent grants it; the row's `capabilities`, `available`, `binary` and `version` are those of the first available one. `account` is `{ signed_in, kind?, detail? }` from that surface, read without a turn, and absent when it cannot tell. `rejected` lists driver files that failed to load, `{ path, reason }` |
| `device(name).install({ ref? })` | `{ device, ok, head?, bun, shipped?, repository_unreachable?, detail? }`. Clones the skill to `~/.fap-drivers-skill-src`, checks out `ref` (default `origin/master`) and links `~/.agents/skills/fap-drivers`. Stops when that path is a plain folder (exit 3). It rides the route the Link takes there (`references/link.md` section 4): over a pipe from `links.json` or `connect({ pipes })` the skill there installs itself, else one command over herdr-core or ssh. When that machine's git cannot reach GitHub, the caller fetches its own checkout (when it can), resolves `ref` there and ships that commit as a git bundle over the same route; `shipped` names it, and the far side refuses any other HEAD. `repository_unreachable: true` says that machine's git could not reach GitHub and nothing was shipped. A reach whose own words prove it never started the install (a machine herdr-core does not know, an ssh session that never opened) answers `device_unavailable`, `details.via` naming the reach. `bun` says whether bun is on that machine's PATH, however the install ends |
| `fap.threadPort()` | `{ list, read, send }` in the shape omo's relay helpers (`sendToThreads`, `readThreads`) take; rows are `{ thread, name, machine? }` |

`hello` is the handshake a caller's Link asks before it sends calls to another machine:

```ts
{ kind: "ok", link: 1, ops, access, preset_ceiling, host_id, vocabularies, skill_head? }
```

`access` and `preset_ceiling` are the machine's ceilings, which its owner sets in `~/.config/fap-drivers/access.json` (another path through `FAP_DRIVERS_ACCESS_CONFIG`, a name no caller hands over):

```json
{ "access": "operate", "preset_ceiling": "auto" }
```

`access` is `read`, `operate` or `full`: a call whose access level (section 11) is above it is refused with `scope_denied`, `details.reason: "access_ceiling"`, naming `op`, the `access` it needs and the `ceiling`. `preset_ceiling` is the most permissive preset a thread there may run with, from `full-access` down through `auto` and `accept-edits` to `read-only`: a create naming a preset above it, or naming `extra_args` or `checks` while it is below `full-access` (either could run above the preset), is refused with `scope_denied` and `details.reason: "preset_ceiling"`, naming the `field`, the `preset`, the `ceiling` and the presets `allowed`. A create that names no preset gets the harness's default kept under the ceiling (`full-access` when the harness lists it and the ceiling allows it, else the first preset it lists under the ceiling), and a send to a thread made above a ceiling lowered since is refused the same way. Either field left out stays at the top; with no file the machine answers everything, as before. A file that cannot be read or parsed counts as `read` and `read-only`, and its refusals carry `details.config_problem`. The file is read on every call, so a change applies to the next one. The check runs where every face dispatches a call, so the SDK, `cli.ts`, the MCP server and `link serve` refuse alike. A caller checks another machine's ceilings from its last `hello` before it sends a call there, and refuses with the same codes, `details.device` and a message ending `Nothing was sent.`; such a refusal, like the machine's own, changed nothing.

`vocabularies` lists the event vocabularies its `events` serves (`[1, 2]`, section 7); a host that does not report it serves only vocabulary 1. `ops` names every call the skill there answers, `host_id` is the id that machine keeps in `<state_dir>/host.json`, and `skill_head` is the commit its skill is checked out at. No face offers the call: `bun cli.ts call hello` prints this machine's answer, and `fap.device(name).call("hello", {})` asks another machine's. A skill from before the handshake answers it with `unsupported` and `next_action: device("<name>").install()`.

A `capabilities` object: `steer`, `resume`, `fork` (booleans), `structured_output` (`native`, `prompted`), `usage` (`tokens`, `tokens+cost`, `none`), `presets`, `reasoning`, `handover` (`native`, `skill-dir`, `index`), `models` (`listed`, `free`), `placement` (`local`, `relay`), `message_on_argv: true` where the message is visible in the process list, `strict_schema: true` where `json_schema` is enforced as strict structured output (codex's `app-server`, `app-server-own` and `exec`), `tool_calls_unreported: true` where the harness reports no tool calls and its turns carry no `failures` (every `terminal` surface), `account: true` where the sign-in is readable without a turn (on ACP, an agent that advertises `auth.status`; a sign-out it announces with `auth/status_update` during a turn is a `notice` naming `account_login`), `mcp` (the MCP transports a thread may hand the agent: `stdio`, `http`, `sse`; absent means none), `system_prompt` (the `system_prompt` modes it takes: `append`, `override`; absent means none), `add_dirs: false` where the agent cannot be told the thread's `add_dirs` (a create naming any is refused `unsupported`, reason `add_dirs_unsupported`), `live_reconfigure: true` where a model or reasoning change reaches the running conversation at its next turn, and `content` listing the content block types the surface takes beyond `text` and `resource_link` (`image`, `audio`, `resource`), absent where it takes none.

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

The paths name files on that machine. `watch_command` is a command for this machine, the same whatever the route: `FAP_DRIVERS_STATE='<state_dir>' bun '<this skill>/scripts/cli.ts' watch '<device>/<thread>' --from '<turn_id>'`. It follows the thread through the Link (`references/link.md`), so it needs no shell of its own on the device.

Tools (`omo` with `connect({ tools })`):

```ts
{ transport: "tools", thread, device, monitor: { type: "rpc", target }, turn_id?, delivery? }
```

## 7. Events


`references/fap-events.md` describes vocabulary 2, the entity vocabulary, kind by kind, with its rules, the mapping from each harness and the conformance clauses E01 to E27.
`events()` yields stored events whole, each with `seq`, `turn_id` and `at`:

| kind | Fields |
|---|---|
| `turn_started` | `model` |
| `tool` | `name`, `content` (the input at start, the output at end), `failed?` |
| `assistant` | `text`, the answer text gathered until a tool starts or the turn ends |
| `steered` | `steer_id` |
| `turn_ended` | `status`, `response`, `error?` |
| `idle` | none; only with `until_idle`, once no runner holds the thread |

A runner has no human to ask: every approval or question a harness raises (`command`, `file_change`, `permission`, `question`, `other`) is answered by the thread's preset and logged as a `notice` such as `declined command (read-only)`. `full-access` allows every kind but `question`, `accept-edits` allows `file_change`, `auto` and `read-only` decline. A harness whose driver raises requests through the kit's peer also records each as a `request` and a `request_resolved` event of vocabulary 2 (`outcome` `auto` with `by: { actor: "preset", preset }` when the preset answered, `answered` with the caller's `by`, `timed_out` when an `answer_ms` window closed, `cancelled` when the turn was interrupted or ended), and with `requests: "wait"` or `{ answer_ms }` waits for `request_answer` first. `thinking`, `usage` and `notice` events stay in `events.ndjson` and are not yielded. Without `replay`, `from_turn` or `from_seq`, a stream skips turns that had already ended. `eventLine(event)` renders the one-line form `watch` prints. While a stream waits for a thread's next change it counts in that thread's fleet row (`watched`); a process that stops on a signal can `await release_watches()` (exported beside `connect`) before it exits, so its streams stop counting at once instead of at the next fleet read. Tools `omo` threads refuse `events()` with `unsupported`.

### The entity vocabulary

`events({ ..., vocabulary: 2 })` yields event vocabulary 2 instead: `turn_started`, `steered` and `turn_ended` as above, and in place of `assistant` and `tool` the entity events below, each with `seq`, `turn_id`, `at` and `v: 2`. Without `vocabulary`, or with `1`, the stream is the one above, unchanged. An entity is keyed by its kind and its id: an upsert patches the fields it carries, and a `_chunk` appends its `content` (or `data`) to the entity's accumulating field. Fields are snake_case, and any event may carry `_meta`, passed on unchanged. `cli.ts watch <thread> --vocabulary 2` prints them.

| kind | Id | Fields |
|---|---|---|
| `message`, `message_chunk` | `message_id` | `role` (`user`, `assistant`, `thought`, `system`); `content`: blocks (upsert) or one block (chunk); `name?` |
| `peer_message`, `peer_message_chunk` | `message_id` | Traffic with another thread: `sender?`, `recipient?`, `sender_message_id?`, `recipient_message_id?`, `content` |
| `tool_call`, `tool_call_chunk` | `tool_call_id` | `name?`, `title?`, `tool_kind?`, `status?` (`pending`, `in_progress`, `paused`, `completed`, `failed`, `cancelled`, or one the agent added, `_`-prefixed), `agent_status?` (the agent's status exactly as sent, when it is none of the six), `content?` (`content`, `diff`, `terminal` or `thread` items), `locations?`, `raw_input?`, `raw_output?`, `parent_tool_call_id?`, `capabilities?` |
| `terminal`, `terminal_chunk` | `terminal_id` | `command?`, `cwd?`, `output?`, `exit_status?`, `size?`, `truncated?`, `capabilities?`; a chunk's `data` is base64 bytes |
| `plan`, `plan_removed` | `plan_id` | `entries` (`{ content, status, priority?, group? }`) or `markdown` and `path?`, the whole plan; `plan_meta?`, the plan's own `_meta` |
| `compaction`, `compaction_chunk` | `compaction_id` | `status?`, `summary?`, `error?`, `tokens_before?`, `tokens_after?`, `trigger?`, `reason?` |
| `subagent` | `thread` | `parent_turn_id?`, `tool_call_id?`, `native_id?`, `title?`, `description?`, `agent_type?`, `cwd?`, `additional_directories?`, `state?`, `state_snapshot?`, `request_id?`, `capabilities?`, `orphaned?`; parent interrupt cancels cancellable running children and marks non-cancellable ones `orphaned: true` |
| `request`, `request_resolved` | `request_id` | A permission request or an elicitation (outcomes `answered`, `declined`, `cancelled`, `timed_out`, `auto`): `request_kind`, `approval_kind?`, `title`, `description?`, `subject?`, `options?`, `schema?`, `url?`, `blocking`, `deadline?`, `fallback?`, `unshowable?`; resolved with `outcome`, `answer?`, `by?` |
| `state` | none | `state` (`running`, `idle`, `requires_action`, `unknown`), `stop_reason?`, `background?` |
| `info` | none | `name?`, `title?`, `cwd?`, `model?`, `reasoning?`, `preset?`, `updated_at?` |
| `usage` | none | `input_tokens`, `output_tokens`, `thinking_tokens`, `cache_read_tokens`, `cache_write_tokens?`, `total_tokens`, `context_used?`, `context_size?`, `cost?` (`{ amount, currency, _meta? }`) |
| `notice` | none | `severity` (`info`, `warning`, `error`), `title`, `description?` |
| `config`, `commands` | none | The whole current set: `options`, `commands` |
| `replay_complete` | none | The end of a replay |
| `other` | none | Kept whole: `update`, an agent's update the host has no kind for, or `event`, a stored kind a newer host wrote |

Every driver's thread has both vocabularies: the writer of the log turns `assistant` text into `message_chunk` events, `thinking` into thought chunks, each tool call into one `tool_call` entity, and `usage` and `notice` into theirs, and a driver that speaks the entity vocabulary gets today's events derived from it.

`subscribe({ thread, replay?, until_idle?, from_turn?, from_seq?, vocabulary?, all_scope? })` follows a thread of this machine through its Link: its first value is `{ kind: "cursor", seq }`, the `seq` the events after it start after, so a caller that loses the stream can resume with `from_seq: seq + 1` and miss nothing.

`watch_all(signal?)` yields `{ name, event }` for every thread of the state folder and every open device thread this machine created, until `signal` aborts; `cli.ts watch --all` prints it. A device subscription that drops after its start came back goes on from the last `seq` it yielded, on every route, and prints nothing. One cut before its start came back ends with `cursor_unknown` and yields `{ name, notice }`, because its redial begins where the thread stands then and events in between may be missing; a reach this machine could not start at all, such as an `ssh` that fails with `ENOENT`, yields a notice too. Either is dialled again on the next change.

On the hc exec route, each `watch_all` watcher uses at most one poll per resolved device. A device with only idle pointers holds no long poll. Pointer changes, send receipts and rescans trigger a nonblocking catch-up from each pointer's cursor. An older receiver without the batch command produces an update notice instead of starting one long poll per thread.

`host.poll_many(settings, specs, wait_ms, wakeSince?)` serves the internal `stream poll-many` protocol. Each entry in `specs` names a `thread`, supplies `byId` for exact ID or bare selection, and can set its own `all_scope`, `from_seq`, `from_turn`, `replay`, `until_idle` and `vocabulary`. The reply is an array in request order: `{ thread, events, seq, active }` on success or `{ thread, error }` for a refused thread. Resume after `seq`, including when no event matched the vocabulary.

With `wakeSince` set to `"initial"`, successes also return an opaque `wake_token`. Passing that token to the next poll lets a write on the device wake the batch without making parked threads part of its long poll. The token does not replace a thread's `seq`.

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
| `FAP_DRIVERS_STATE` | State folder |
| `FAP_DRIVERS_WORKSPACE` | Workspace |
| `FAP_DRIVERS_SKILL_ROOTS` | Skill folders, a path list |
| `FAP_DRIVERS_MEMORY_ROOT` | Memory root |
| `FAP_DRIVERS_PATH` | Extra driver folders, a path list, after `~/.config/fap-drivers/drivers` |
| `FAP_DRIVERS_ACCESS_CONFIG` | The machine's ceilings file, in place of `~/.config/fap-drivers/access.json` (section 5, `hello`) |
| `FAP_DRIVERS_TRANSPORT` | `hc` or `ssh`, to force the reach |
| `FAP_DRIVERS_KILL_AFTER_MS` | How long an interrupted turn may take before its process group is killed (default 10000) |
| `FAP_DRIVERS_RELAY_POLL_MS` | How often an `omo` turn polls the relay (default 3000) |
| `FAP_DRIVERS_POINTER_RESCAN_MS` | How often `watch --all` rescans device pointers |
| `FAP_DRIVERS_VIA` | Set by the SDK on a call that arrived over herdr-core |
| `FAP_DRIVERS_THREAD` | Set by the runner for every child: its own thread id. A thread it creates records it as the creator |
| `FAP_DRIVERS_MACHINE` | Set by the runner for every child: the machine id. Read as this machine's id in node ids; default the whole host name, under the machine-id rule (`references/link.md` section 7) |
| `FAP_DRIVERS_SERVE_TOKEN` | The bearer token `cli.ts serve` requires; needed to bind off the loopback |
| `FAP_DRIVERS_LINK` | `exec` keeps every call to another machine on the per-call route; `pipe` requires a pipe and refuses the call when none can be held (`references/link.md` section 3) |
| `FAP_DRIVERS_LINK_STRICT` | `1` passes every parameter and result of a call on this machine through JSON, as a call to another machine is; this machine's part of `fleet_events` and `watch_all` does not cross its Link, so it is not passed (`references/link.md` section 1) |

Every child gets the client's environment minus an empty or missing `SSL_CERT_FILE` or `SSL_CERT_DIR`. The `omo` and `omo-compatible` children also lose `PI_*`, `SENPI_*` and `OMO_*`. After that scrub every child is given `FAP_DRIVERS_THREAD` and `FAP_DRIVERS_MACHINE`.

## 10. Limits

- A message is at most 32768 bytes. Put a long text in a file and name the file.
- A `request` event in the thread log and any ACP permission request passed to an editor share the same bounds: runnable escaped text is at most 16384 characters (`RUN_MAX`), a whole request at most 131072 characters of JSON (`REQUEST_MAX`), nesting at most 64 levels (`DEPTH_MAX`), and a single `_meta` object at most 8192 characters (`META_MAX`). Request secrets are masked and bounds are enforced at write time (marking an over-cap or over-deep request `unshowable` instead of writing raw oversized payloads), and all event-log readers sanitize and single-escape requests on read. Neither pinned ACP schema (v1 or v2) sets a permission size limit, so `RUN_MAX` is the host's own bound for human readability.
- `wait_ms` is at most 600000; `max_bytes` at most 1048576.
- A remote call times out after 120 s, a fleet read of one machine after 20 s; a device name is letters, digits, `.`, `_` and `-`.
- An origin keeps at most 32 ancestors.
- No harness forks a thread.

### Reusing a read or send result

On success, `thread_read` and `thread_send` return `address`, a complete `<machine>/<whole-thread-id>` suitable as the next call's `thread`. This also applies to keyed send replays. On a reach, `device` still names the actual transport destination (for example `coord[CLI]`); it need not be the machine spelling in `address`. Sending to a fleet ID such as `coordinator/<uuid>` returns that same address. A bare selector returns the resolved thread's address, not its title or prefix. A bound tools result uses the stable relay device and session ID. The existing `thread`, `device` and `turn_id` fields keep their meanings: a thread-tools result still returns the receiver's thread ID in `thread`, and only `address` adds its machine. A thread-tools `monitor.target` is that address, so it can be watched from another machine.

An optional `tools.callById({ op, device, thread, ...params })` handles a relay operation only if the receiver can bind that whole ID (and any named `turn_id`) atomically. Do not implement it by looking up a title and invoking a second resolving API. The SDK asks for it with `in`, so a port that reads a function for every name (omo's eval `tool`) counts as lacking it. Without that capability, a qualified read goes to `thread_read` with the qualified address and answers only if that whole thread ID answered; any other qualified relay operation is refused before dispatch (`identity_unbound`, or `session_only` for a named interrupt).

## 11. Every call, from the registry

Each call is declared once, as an op under `scripts/src/ops/`. The SDK, the command line (`cli.ts call <op>`, `cli.ts thread <verb>`) and the MCP server (`cli.ts mcp`) are built from that declaration, and the table below is rendered from it by `op_list()`. In `scripts/`, `bun tools/render-reference.ts` checks that the table here is the rendered one and `--write` renders it again; a test runs the same check, so a schema changed without `--write` fails `bun run verify`.

The command line and the MCP server run a call on another machine as `fap.device(name)` does. `cli.ts thread <verb>`, `install`, `harnesses` and `models` take `--device <name>`, and every MCP tool takes an optional `device` argument beside the call's own, except `devices` and `fleet`, which answer for every machine at once. `cli.ts thread <verb>` prints a refusal from that machine, such as `device_unavailable` for one that does not answer, as `error: <code>: <message>` and exits 1, and an MCP tool returns it with `isError: true`. `device` belongs to the faces and is no parameter of the call, so the table below does not list it; a thread named `<device>/<thread>` reaches its machine without it.

`cli.ts acp --harness <id> [--surface <id>] [--device <name>] [--preset <preset>] [--keep-running]` is an ACP agent on stdin and stdout, for an editor started with that command. A session is a thread of that harness, on this machine or on `<name>`, and a session id is a bare thread id: a thread's name, a `<device>/` address or a thread of another harness is refused (`-32602`, or `-32002` for another harness's thread) before the host is asked anything. `initialize` answers v1 or v2, the highest at or below the version asked (`-32022` naming both below 1), with the harness's capabilities: for a surface on the ACP wire whose probe spoke that version, the agent's own capability objects and `_meta` at the same paths.

| The editor sends | The face calls | Note |
|---|---|---|
| `session/new` | `thread_create` with `requests: "wait"` and the editor's `client` block | The agent is declared that client's display markers and `_meta`. On v1 the presets come back as `modes`. `--preset` is the preset of the sessions the face creates, not a ceiling on the threads it loads. MCP servers and a system prompt are refused `-32602` until the host takes them |
| `session/load` (v1), `session/resume` | `thread_read`, `events({ vocabulary: 2, replay })` | A load, and a v2 resume with `replayFrom: { type: "start" }`, replay the ended turns' log first, prompts included; a turn still open is then followed live. On v2 the replay ends with `replay_complete` |
| `session/list` | `thread_list` | The harness's threads in a folder, a page at a time |
| `session/prompt` | `thread_send` with the editor's blocks as `content` | On v1 the reply waits for the turn and names its stop reason (the agent's own when it gave one); on v2 it names the user message and a `state_update` ends the turn |
| `session/cancel` | `thread_interrupt` | |
| `session/close` | `thread_interrupt` | The thread stays idle and resumable |
| `session/delete` | `thread_close`, then `session_delete` where the harness can | Archives the thread and deletes the agent's own session behind it, which cannot be undone |
| `session/set_mode` (v1), `session/set_config_option` | `thread_config_set` | Applied at the next turn |
| `authenticate`, `auth/login`, `logout`, `auth/logout` | `account_login`, `account_logout` | |
| `tool_call/cancel`, `terminal/cancel` | `entity_cancel` | |

Every event of the entity vocabulary reaches the editor as `session/update`, and every `request` as `session/request_permission` or `elicitation/create` (an editor that declared no elicitation for that mode is not asked, and the request is declined), answered with `request_answer`. A request another caller answers first is withdrawn with `$/cancel_request`. Everything the face puts to an editor in a request passes one walk at the hand-off (`faces/acp/shown.ts`). Each key is cleaned first and the rules are chosen by the cleaned path; a key that cleaning would change, or two keys that clean to one, decline the request. A hidden character is one that acts on a terminal or an editor or changes how text reads without showing itself, chosen by Unicode property: a control (Cc), a format character (Cf: bidirectional marks and overrides, zero-width characters, the soft hyphen, tag characters, the BOM), a line or paragraph separator, a space other than U+0020, a surrogate, a private-use or unassigned code point, a default-ignorable code point (variation selectors, the combining grapheme joiner, the Hangul fillers and the like), and four that draw nothing (the braille blank, the object replacement character, the musical null notehead, a Khitan filler). Text the editor shows (a title, a description, option names and kinds, a form's labels, descriptions and choices, the strings inside `_meta`) is stripped of escape sequences and hidden characters but newline and tab, a line or paragraph separator becomes a newline, and each string is cut at 4096 characters, between characters, ending `… [truncated]`. What will run (a command and its `cwd`, a tool call's raw input, a v1 diff's path and texts, a v2 diff's changed paths and patch text, a location's path) is escaped instead and never cut: a backslash is written `\\`; a hidden character (newline and tab included) as `\xHH` below U+0100, `\uHHHH` up to U+FFFF and `\u{H...}` above; every other character as itself, so the text reads back to the same characters; one whose escaped form is over 16384 characters declines the request, since a person cannot approve what they cannot see. An id the editor's reply must echo (`toolCallId`, `optionId`, `elicitationId`) must be a string of 1 to 256 characters with nothing hidden, and an elicitation's `url` an `http` or `https` url of up to 2048 characters with no credentials, no backslash, no surrounding spaces and nothing hidden. A request nested deeper than 64 levels, larger than 131072 characters of JSON, or one the walk cannot read is not put to the editor either, and is declined (its reject option, `decline` for an elicitation, else its turn is interrupted) with a named `comment` explaining why — forwarded to the agent as `_meta["omo-harness/reason"]` on the response outcome (or on the response when cancelled) — and a sanitized `session/update` `notice` to the editor naming the request's cleaned title and reason without showing what would run. A `_meta` whose JSON is over 8192 characters is left out, at the wire (so the thread's log keeps none) and at the hand-off, with a warning on the face's stderr. An editor should show raw input as data, never execute or reinterpret it. Every `session/update` the face sends passes the same rules (`shownUpdate`), with three differences, since an update cannot be declined: an id or a link without its shape is escaped instead, the same way every time, so the updates of one tool call still match; an object whose discriminator (a type, a kind) is not clean, or a key that cleaning would change, is escaped whole and visibly; and a message's text is stripped but never cut, since long content must arrive whole. What runs (a tool call's raw input, a diff anywhere, a location's path, a child session's `cwd` and `additionalDirectories` in `subagent_update`) is escaped and never cut. On v1, which asks only about a tool call, a command is shown as an `execute` tool call whose title is the command itself, escaped whole (an editor draws an execute call's title as its command and may never draw its raw input); its content puts the host's line first (`Folder:`, the folder escaped whole in a Markdown code span, since an editor draws content as Markdown; a folder whose line would pass 4096 characters is declined, never cut) and then the agent's words, each labelled (`Agent's title:`, `Agent's description:`) and escaped onto one line, so a line break in them cannot start a line that reads as the host's; its folder is also a location, and its raw input keeps command and folder. The subject's type decides what is shown, read only when clean: a command subject is shown as its command whatever else it carries, and a subject whose type is not clean, a command subject without a command to run (missing, not text, or blank; declined on v2 too), or a subject of a type v1 cannot show is declined. An editor answers every pending request of a session it has open, also one raised by a turn another caller started, and the host's preset ceiling still decides an allow. A request is never left waiting: what the editor dismisses (`cancelled`), fails to answer, or answers in a way the host refuses is declined by its `reject_once` option, then any reject option, and with neither its turn is interrupted. A load replays the log without asking again; only the requests still pending are put to the editor. When the editor goes (its input ends, or SIGTERM, SIGINT or SIGHUP), the turns the face started are stopped unless `--keep-running`, a prompt still being sent included. A thread the face created keeps `requests: "wait"` afterwards, so a turn left running with `--keep-running`, or sent by another caller later, waits for `request_answer` on each request it raises.

A call's first row gives its access level and its retry class. The access level (`read`, `operate`, `full`) is declared on every call, `hello` reports the machine's ceiling, and a call above it is refused (section 5, `hello`). A `read` call changes nothing, so the pipe route sends it once more on a fresh pipe when its answer was lost; a `write` call is never sent twice, and on the pipe route its lost answer is `delivery_unknown` (`references/link.md` section 6). `(internal)` marks a call that no face offers (`cli.ts thread`, `cli.ts mcp`) and no client has a method for: the Link asks `hello`, another machine asks `thread_receipt`, and `fleet()` reads `fleet_local`. `call(op, params)` still runs each of them by name.

Each parameter row gives what the parameter takes and its description, both from its schema in `scripts/src/ops/fields.ts`. `required` means the schema refuses the call without it, and a parameter given as `null` counts as left out. A call may refuse more than its schema says: `thread_create` without `harness` answers `invalid_arguments` with the harness ids it takes.

<!-- calls: rendered from op_list() by scripts/tools/render-reference.ts; change src/ops, then run it with --write -->
| Call | Access | Retry | Parameter | Takes | Description |
| --- | --- | --- | --- | --- | --- |
| `thread_receipt` (internal) | read | read | | | Look up the receipt for a keyed mutation. |
| `thread_receipt` (internal) | read | read | any field | any JSON | The original keyed call. |
| `thread_create` | operate | write | | | Create a thread. |
| `thread_create` | operate | write | `harness` | string | A harness id, as harnesses lists them. |
| `thread_create` | operate | write | `prompt` | string | First message, or pass content; without either the thread waits. |
| `thread_create` | operate | write | `content` | list of objects | Content blocks instead of text: text, image, audio, resource_link, resource. A block is at most 5 MiB decoded, the message 20 MiB. |
| `thread_create` | operate | write | `attachments` | list of strings | 1 to 20 absolute paths of files on the thread's machine, sent after the text as resource_link blocks. |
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
| `thread_create` | operate | write | `defaults` | boolean | False skips this machine's default skills and preamble. |
| `thread_create` | operate | write | `add_dirs` | list of strings | Extra folders, against cwd. |
| `thread_create` | operate | write | `extra_args` | list of strings | Appended to the harness argv. |
| `thread_create` | operate | write | `handover` | `all`, `none` or object | The skills handed over. Default: all. |
| `thread_create` | operate | write | `memory` | `auto` or object | The memory folders named. Default: auto. |
| `thread_create` | operate | write | `parent` | `auto`, `none` or object | The session the child reads. Default: auto, the calling one. |
| `thread_create` | operate | write | `origin` | object | Who creates the thread. |
| `thread_create` | operate | write | `json_schema` | object | What each answer satisfies. |
| `thread_create` | operate | write | `writes` | list of strings | PR refs, branches or files no other live thread may write. |
| `thread_create` | operate | write | `checks` | list of objects | Commands the runner runs after every turn; receipts in turn.checks. |
| `thread_create` | operate | write | `requests` | `preset`, `wait` or object | Who answers the harness's requests. Default: preset, at once. |
| `thread_create` | operate | write | `config` | object | The agent's config options to start with, by option id; applied when the session opens. |
| `thread_create` | operate | write | `session` | string | One of the agent's own sessions, continued as this thread; its history is replayed. |
| `thread_create` | operate | write | `client` | object | The client creating the thread: what it can draw is declared to the agent. |
| `thread_create` | operate | write | `mcp_servers` | list of objects | MCP servers the agent connects to, each on a transport the agent advertises; sent at every session open. |
| `thread_create` | operate | write | `system_prompt` | string or object | Instructions the agent combines with its own: append (the default) or override, as it advertises. |
| `thread_create` | operate | write | `sender` | string | Who sends: the message reaches the harness as [sender] message. |
| `thread_send` | operate | write | | | Send a message to a thread. |
| `thread_send` | operate | write | `thread` | string; required | Id, name, alias, or &lt;device&gt;/&lt;whole id&gt;. |
| `thread_send` | operate | write | `all_scope` | boolean | Reach every workspace's threads. |
| `thread_send` | operate | write | `message` | string | The prompt of a turn; or pass content. |
| `thread_send` | operate | write | `content` | list of objects | Content blocks instead of text: text, image, audio, resource_link, resource. A block is at most 5 MiB decoded, the message 20 MiB. |
| `thread_send` | operate | write | `attachments` | list of strings | 1 to 20 absolute paths of files on the thread's machine, sent after the text as resource_link blocks. |
| `thread_send` | operate | write | `delivery` | `auto`, `steer`, `follow_up` | Default: auto. |
| `thread_send` | operate | write | `expected_turn_id` | string | The running turn the message is for. |
| `thread_send` | operate | write | `summary` | string | A short label the turn is shown with. |
| `thread_send` | operate | write | `sender` | string | Who sends: the message reaches the harness as [sender] message. |
| `thread_send` | operate | write | `idempotency_key` | string | A repeat with this key answers the first. |
| `thread_send` | operate | write | `mcp_values` | list of objects | The MCP server env and header values given at thread_create, for a runner this send starts. |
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
| `thread_read` | read | read | `limit` | number | How many newest items, 1 to 200. Default 60. |
| `thread_read` | read | read | `view` | `messages`, `full` | Default: messages, a tool item as one line naming it; full keeps it whole. |
| `thread_rename` | operate | write | | | Change a thread's name or alias. |
| `thread_rename` | operate | write | `thread` | string; required | Id, name, alias, or &lt;device&gt;/&lt;whole id&gt;. |
| `thread_rename` | operate | write | `all_scope` | boolean | Reach every workspace's threads. |
| `thread_rename` | operate | write | `idempotency_key` | string | A repeat with this key answers the first. |
| `thread_rename` | operate | write | `name` | string | Unique among live threads. |
| `thread_rename` | operate | write | `alias` | string | A second name, unique among live threads. |
| `request_answer` | operate | write | | | Answer a request a thread's harness is waiting on. |
| `request_answer` | operate | write | `thread` | string; required | Id, name, alias, or &lt;device&gt;/&lt;whole id&gt;. |
| `request_answer` | operate | write | `all_scope` | boolean | Reach every workspace's threads. |
| `request_answer` | operate | write | `request_id` | string; required | A pending request, as thread_read lists it. |
| `request_answer` | operate | write | `option_id` | string | The option chosen, for a request with options. |
| `request_answer` | operate | write | `answer` | any JSON | The answer to a request without options. |
| `request_answer` | operate | write | `comment` | string | Said to the harness beside the answer. |
| `request_answer` | operate | write | `digest` | string | SHA-256 digest of the pending request shown to the approver. |
| `thread_config_get` | read | read | | | Read the config options a thread's agent offers, with their values. |
| `thread_config_get` | read | read | `thread` | string; required | Id, name, alias, or &lt;device&gt;/&lt;whole id&gt;. |
| `thread_config_get` | read | read | `all_scope` | boolean | Reach every workspace's threads. |
| `thread_config_set` | operate | read | | | Set or release (value: null) one of a thread's agent config options; applies from the next turn. |
| `thread_config_set` | operate | read | `thread` | string; required | Id, name, alias, or &lt;device&gt;/&lt;whole id&gt;. |
| `thread_config_set` | operate | read | `all_scope` | boolean | Reach every workspace's threads. |
| `thread_config_set` | operate | read | `config_id` | string; required | An option's id, as thread_config_get lists it. |
| `thread_config_set` | operate | read | `value` | string or boolean or null; required | A select option's value id, true or false for a boolean option, or null to release a held value. |
| `sessions` | read | read | | | List a harness's own sessions on a machine, a page at a time. |
| `sessions` | read | read | `harness` | string; required | A harness id, as harnesses lists them. |
| `sessions` | read | read | `cwd` | string | A folder there. Default: the workspace. |
| `sessions` | read | read | `cursor` | string | The next_cursor of the page before. |
| `sessions` | read | read | `surface` | string | A surface id. Default: the first usable. |
| `session_delete` | full | write | | | Delete one of a harness's own sessions on a machine. |
| `session_delete` | full | write | `harness` | string; required | A harness id, as harnesses lists them. |
| `session_delete` | full | write | `session_id` | string; required | One of the agent's own sessions, as sessions lists it. |
| `session_delete` | full | write | `surface` | string | A surface id. Default: the first usable. |
| `account_login` | operate | write | | | Sign a harness in on a machine, or answer the command a person runs to. |
| `account_login` | operate | write | `harness` | string; required | A harness id, as harnesses lists them. |
| `account_login` | operate | write | `method_id` | string | A sign-in method of the agent, as harnesses() lists it. Default: its first. |
| `account_login` | operate | write | `surface` | string | A surface id. Default: the first usable. |
| `account_logout` | operate | write | | | Sign a harness out on a machine. |
| `account_logout` | operate | write | `harness` | string; required | A harness id, as harnesses lists them. |
| `account_logout` | operate | write | `surface` | string | A surface id. Default: the first usable. |
| `harnesses` | read | read | | | List harnesses and available surfaces. |
| `harnesses` | read | read | `account` | boolean | Add each row's sign-in state. |
| `harnesses` | read | read | `harness` | string | A harness id, as harnesses lists them. |
| `harnesses` | read | read | `refresh` | boolean | Ask the harness again, past the cache. |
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
| `install` | full | write | `ref` | string | What to check out. Default: origin/master. |
| `install` | full | write | `shipped` | string | The whole commit id bundle carries; install checks out exactly it. |
| `install` | full | write | `bundle` | string | A base64 git bundle of shipped, for a machine whose git cannot reach GitHub. |
| `install` | full | write | any other field | | Dropped before the call runs. |
| `entity_cancel` | operate | write | | | Stop one tool call or terminal of a running turn. |
| `entity_cancel` | operate | write | `thread` | string; required | Id, name, alias, or &lt;device&gt;/&lt;whole id&gt;. |
| `entity_cancel` | operate | write | `all_scope` | boolean | Reach every workspace's threads. |
| `entity_cancel` | operate | write | `entity` | `tool_call`, `terminal`, `subagent`; required | What the entity is: a subagent is named by its thread id. |
| `entity_cancel` | operate | write | `entity_id` | string; required | Its id, as the turn's events name it. |
| `lane_send` | operate | write | | | Send another agent a message: the address line and the standing rules are put first for you, and the send is counted. |
| `lane_send` | operate | write | `to` | string; required | The thread the message is for: id, name, alias or &lt;device&gt;/&lt;id&gt;. |
| `lane_send` | operate | write | `task` | string; required | The task id the message is about. |
| `lane_send` | operate | write | `attempt` | integer; required | Which try at the task: 1 for the first. |
| `lane_send` | operate | write | `message` | string; required | The text, sent after the address line and the rules. |
| `lane_send` | operate | write | `from` | string | Your seat. Default: the thread or session calling. |
| `lane_send` | operate | write | `reply` | string | Where answers go. Default: the same as from. |
| `lane_send` | operate | write | `dry_run` | boolean | Return the body; send and record nothing. |
| `lane_accept` | read | read | | | Decide whether a worker's report is done: exit 0 with nothing run, a failed, stale or expired check, or any status but delivered is not. |
| `lane_accept` | read | read | `report` | object; required | The worker's report, as REPORT_SCHEMA shapes it (a version 1 report reads as unknown). |
| `lane_accept` | read | read | `input_hash` | string; required | The head or tree as it is now. |
| `lane_accept` | read | read | `now` | string | ISO 8601 time to judge at. Default: now. |
| `lane_report` | read | read | | | Count lane_send calls and how many carried the standing rules, from its ledger. |
| `lane_report` | read | read | `since_days` | integer; required | How many days back to count. |
| `lane_keep` | operate | write | | | Copy evidence out of a run folder before it is removed; answers each copy's sha256 and writes them as a receipt. |
| `lane_keep` | operate | write | `paths` | list of strings; required | Files or folders to keep (a folder: every file under it). |
| `lane_keep` | operate | write | `dest` | string; required | A folder outside the run folder; the receipt is written there. |
| `lane_clean` | operate | write | | | Remove a run folder only when every file under it is in lane_keep's receipt with an unchanged copy; otherwise refuse no_receipt. |
| `lane_clean` | operate | write | `dir` | string; required | The run folder to remove. |
| `lane_clean` | operate | write | `receipt` | string; required | The receipt.json lane_keep wrote. |
| `env_state` (internal) | operate | read | | | A token of this machine's current values for listed names, keyed with a secret that stays here; spends no challenge. |
| `env_state` (internal) | operate | read | `names` | list of strings; required |  |
| `env_state` (internal) | operate | read | `caller` | string; required | Who asks, as its origin names it; each caller has its own bound. |
| `env_challenge` (internal) | operate | read | | | A one-use salt this machine picks for comparing listed environment names; limited per caller and per machine. |
| `env_challenge` (internal) | operate | read | `names` | list of strings; required |  |
| `env_challenge` (internal) | operate | read | `caller` | string; required | Who asks, as its origin names it; each caller has its own limit. |
| `env_match` (internal) | operate | read | | | Which names the caller's salted digests match on this machine, under a challenge; spends the challenge. |
| `env_match` (internal) | operate | read | `challenge` | string; required | The challenge env_challenge answered. |
| `env_match` (internal) | operate | read | `digests` | object; required | Per name, the caller's salted sha256 of its own value, or null. |
| `lane_env_check` | operate | read | | | Compare this caller's values for the names with a machine's own without either value or its digest leaving its machine; refuse env_mismatch naming the names that differ. |
| `lane_env_check` | operate | read | `names` | list of strings; required | The environment names to compare. |
| `lane_versions` | read | read | | | The skill commit a machine has installed beside the commit the spec describes; version_skew when they differ. |
| `lane_versions` | read | read | `spec_ref` | string | The commit the spec describes, or the spec's line naming it (owner/repo@sha). |
| `writes_handoff` | operate | write | | | Move a resource from the live thread that writes it to another live thread, so the second is its one writer. |
| `writes_handoff` | operate | write | `resource` | string; required | A resource a live thread writes, as its writes name it. |
| `writes_handoff` | operate | write | `to` | string; required | The live thread that writes it from now on: id or name. |
<!-- calls: end -->

## 12. Lanes

Three calls make the lane rules tool defaults instead of prose a lead pastes (scripts/src/lane/).

`lane_send({ to, task, attempt, message, from?, reply?, dry_run? })` builds the body and sends it with `thread_send` to `to`:

```
to=<to> task=<task> attempt=<attempt> from=<from> reply=<reply>
[dependency-parallelism@1] ...
[report-status@1] Report delivered, partial or blocked. Only the verifier says done.
...

<message>
```

`from` defaults to the creator id of the caller (the harness thread, omo session, terminal or process, as an origin's `by.id`), `reply` to `from`. Each rule line is `[<id>@<version>] <text>`; a changed rule keeps its id and takes a new version. The rules are the six of the parallel-work doctrine (`dependency-parallelism`, `root-cause-scope`, `decision-consolidation`, `computation-reuse`, `dependency-inversion`, `fail-fast-order`) and three of the lane contract (`report-status`, `check-counts`, `address-line`). It answers `{ dry_run: false, delivered, rules }`, `rules` being the `id@version` list, and appends `{ op, at, to, task, attempt, rules, delivered }` to `<state>/lane/ledger.jsonl`. `dry_run: true` answers `{ dry_run: true, body, rules }`, sends nothing and records nothing.

`REPORT_SCHEMA` is version 2: it requires `status`, one of `delivered`, `partial`, `blocked`, and each of `commands` is `{ command, exit_code, ran, failed, input_hash, valid_until }`: how many tests or checks ran and failed, the head or tree it ran against, and the ISO 8601 time after which the result no longer counts. `parseReport` reads a version 1 report (no `status`, commands of `{ command, exit_code }`) as status `unknown`, and answers `undefined` for any other status, `done` included.

`lane_accept({ report, input_hash, now? })` parses `report` and answers `{ verdict: "accepted" }`, or `{ verdict, command? }` with the first refusal: `not_delivered` (status other than `delivered`, `unknown` included), `nothing_ran` (no commands, or a command with `ran: 0`), `check_failed` (an `exit_code` other than 0 or `failed` above 0), `input_changed` (an `input_hash` other than the `input_hash` given), `check_expired` (`valid_until` before `now`, or not a time). `now` defaults to the clock of the call. A report that does not parse is refused `invalid_arguments`.

`lane_report({ since_days })` answers `{ since, calls, with_rules, delivered, rules }` from the ledger: the sends since that many days ago, how many carried rules, how many were delivered, and the count per `id@version`.

`lane_keep({ paths, dest })` copies each file (a folder: every file under it) into `dest`, named by its order so two files of one name never collide, hashes each copy, and writes `dest/receipt.json`; it answers `{ receipt, kept: [{ path, kept, sha256 }] }`. A `dest` that overlaps a kept path is refused `invalid_arguments` with `details.reason: "dest_inside_run"`, and a missing path `not_found`. `lane_clean({ dir, receipt })` removes `dir` only when every file under it is a row of the receipt whose copy lies outside `dir` and still has that sha256, and answers `{ removed, files }`; otherwise it is refused `unsupported` with `details.reason: "no_receipt"` and `details.files`, and nothing is removed. It removes the files it checked one by one and then the empty folders, never recursively, so a file written after the check stops it with `no_receipt` and stays. A missing `dir` is refused `not_found`, a folder given as `receipt` `invalid_arguments`.

`fap.device(name).lane_env_check({ names })` (on the faces: `device`) compares this caller's value of each name (its environment, with what `connect({ env })` handed over on top) with that machine's own, and neither a value nor a digest of the machine's value leaves it. The machine answers the internal `env_challenge({ names, caller })` with a challenge and a salt it picks (good for one match and 60 s); the caller sends the salted sha256 of its own values to the internal `env_match({ challenge, digests })`, and the machine answers only `{ matched, mismatched }`, spending the challenge: of any number of concurrent matches on one challenge exactly one is answered, the rest `invalid_arguments` with `details.reason: "challenge_unknown"`. A name the machine does not set never matches. Only names the machine's owner lists in its own `FAP_DRIVERS_ENV_CHECK_NAMES` (comma-separated) may be asked; any other is refused `scope_denied` with `details.reason: "env_not_listed"`. A machine issues at most 5 challenges per caller and 30 in all per hour, counted one at a time even when calls arrive together, then refuses `scope_denied` with `details.reason: "rate_limited"`. `lane_env_check` answers `{ device, matched }`, or is refused `unsupported` with `details.reason: "env_mismatch"` and `details.names`, the names only. `connect({ check_env: [names] })` runs this check before anything is sent to another machine, on every route there: a call of `fap.device(name)` and a `<machine>/<thread>` address (or the name of a device thread) from this machine's client alike. Before a call the gate reads the machine's internal `env_state({ names, caller })`, at most once per 15 seconds for the same values: a fixed-length token of that machine's current values for the listed names, keyed with a secret kept only there (`lane/env-check/state.key`, mode 0600, new when its state folder is reset). It spends no challenge and is bounded at 120 a minute per caller and 600 a minute in all. A check's answer is kept in the process for at most 10 minutes, keyed by the machine, the names and the caller's own values, and counts only while the machine's token is the one it was checked under, so new clients with the same values reuse it without spending challenges, while a restart, a re-config of the allow-list or a changed value on that machine is checked again once its token is next read (within 15 seconds); a client with other values is checked on its own. A refusal (`env_mismatch`, `env_not_listed`) answers every call on that machine while kept, and the call it held was never sent, so a keyed write reports it as not delivered. `device_unavailable` and `rate_limited` are not kept and are asked again on the next call. A machine whose skill predates the check is refused `unsupported` with `details.reason: "env_check_unsupported"` and its install hint. It is off without `check_env` and never checks this machine. Without it no other call changes: a handed value still overrides the machine's on purpose (section 9).

`lane_versions({ spec_ref? })` on a machine's client (on the faces: `device`) answers `{ device, installed, spec_ref, version_skew }`: `installed` is the skill commit `hello` reports there (`skill_head`), `spec_ref` the commit the spec describes, given as an id or as the line fap's `schema/ops.json` carries (`Generated from sisyphuslabs/omo-harness-skill@<sha> ...`), else `unknown`; a `spec_ref` that holds no commit id is refused `invalid_arguments`. `version_skew` is true when neither commit is a prefix of the other, or when the machine reports no commit id and the spec's is known.

`writes_handoff({ resource, to })` moves a resource from the live thread that writes it to the live thread `to` (id or name) inside the writes admission (`thread_create` with `writes`), and answers `{ resource, from, to }`. Only the holding thread itself or the creator of that thread may call it; anyone else is refused `scope_denied` with `details.reason: "not_permitted"`, and the hold is unchanged. The caller is the creator the calling process reports (`FAP_DRIVERS_THREAD`, else the omo session, else the herdr-core terminal, else the process's parent), the same identity `thread_create` records as `origin.by`. A process that sets those variables can claim another creator's identity, so this check stops a mistaken handoff by another lane, not a hostile process on the same machine and state folder. A lead that ran as a plain process is identified by its parent process, so a later call from a new shell is another creator: hand off from the thread or session that created the holder. The new holder gains it before the old one loses it. A resource no live thread writes, or a `to` that is not live, is refused `not_found`, and a `to` that already holds it `invalid_arguments`. After a handoff left two holders, handing the resource to one of them moves it from the other. When the old holder's record cannot be saved, the call answers `writes_held` with `details.reason: "handoff_partial"` and `details.holders` (both threads now write it, a third is still refused); close one of them or hand it off again. An `owner/repo#n` reference is compared in lower case.

`scripts/tools/check-names.ts` fails when an op, or a field of an op at any depth, has a name that neither the FAP / fap-drivers column of `references/names.md`'s table nor its list of names in use gives; a test runs it, so `bun run verify` does.

`brief()` with a `task` appends the same rule lines to its `<rules>`; a brief without one renders as before. On the command line the calls are `cli.ts lane send|accept|report`, as MCP tools `lane_send`, `lane_accept`, `lane_report`.
