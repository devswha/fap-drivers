# The built-in harnesses

One section per driver in `scripts/src/drivers/`. Each says what surface of the harness is driven, the command line it builds, how a thread resumes, how omo's context reaches the child, the capability object, and the traps found while building it. An agent attached by a FAP spec file is described in `references/fap.md`.

Two shapes of driver exist. A print driver starts one process per turn and reads its output until it exits. An RPC driver starts one process per runner and talks to it in JSON frames on stdin and stdout; the process lives as long as the runner, and the next runner resumes the session from `session.json`.

How omo's context reaches a child depends on `handover`:

- `index`: one text with the parent session pointer, the memory index and the skill index, given as a system-prompt appendix where the CLI has one, else at the head of the first message.
- `skill-dir`: a `handover/` folder in the thread with one pointer skill per handed-over skill and a rule file, added to the harness's workspace.
- `native`: the harness has omo's skills and memory already, so only the parent pointer is handed over.

Every child loses an empty or missing `SSL_CERT_FILE` or `SSL_CERT_DIR` from its environment. Some agent hosts point them at empty stand-ins, and the harness then trusts no certificate.

Contents: agy, agy-acp, claude, codex, omp, omo, omo-compatible, signing in without a browser.

## agy

Antigravity's CLI in headless print mode. One process per turn.

```text
agy --input-format stream-json --output-format stream-json --model <model>
    [--conversation <id>] <preset flags> [--add-dir <dir>]...
    [--settings {"allowNonWorkspaceAccess":true}] [--json-schema <schema>] [--effort <level>] [extra_args]
```

- The message is one NDJSON frame on stdin, `{"event":"user","message":{"content":...}}`, followed by end of input. agy runs one turn, prints its `result` event and exits. The message never reaches the argv.
- Resume: `--conversation` with the conversation id from the previous turn.
- Presets: `full-access` is `--dangerously-skip-permissions`; `auto`, `accept-edits` and `read-only` are `--mode auto`, `--mode accept-edits`, `--mode plan`.
- Context: `skill-dir`. The handover folder is passed with `--add-dir`, and reading outside the workspace is allowed whenever skills are handed over or the preset is `full-access`, because each pointer skill names a file outside the workspace.
- Structured output: `--json-schema`; `result.structured_output` is the parsed value.
- Events: an answer arrives as `agent_response` deltas; a tool step is reported once, when it is done.

| steer | resume | structured_output | usage | presets | reasoning | handover | models | placement |
|---|---|---|---|---|---|---|---|---|
| no | yes | native | tokens | all four | low to max | skill-dir | listed | local |

Default model `gemini-4-neon-high`. `models()` runs `agy models` and parses its `id<TAB>label` rows; if that fails, sign in with an interactive `agy` on that machine.

## agy-acp

agy's Agent Client Protocol server. One process per runner.

```text
agy acp [--dangerously-skip-permissions] [--add-dir <dir>]... [extra_args]
```

- JSON-RPC 2.0 on stdin and stdout: `initialize`, then `session/new` (or `session/resume` with the stored session id), then `session/set_model`, `session/set_config_option thought_level` when a reasoning level is set, and `session/set_mode` for a preset other than `full-access`. A turn is one `session/prompt`; its reply carries `stopReason` and usage.
- Events: `agent_message_chunk` is text, `agent_thought_chunk` is thinking, `tool_call` and `tool_call_update` are tool steps with their output.
- Interrupt: `session/cancel`; the turn ends `interrupted` (`stopReason: cancelled`).
- Presets: `full-access` is `--dangerously-skip-permissions`; `auto`, `accept-edits` and `read-only` are agy's modes `auto`, `accept-edits` and `plan`. A permission request is declined (the turn gets a `notice`), since a runner has no person to ask.
- Context: `index`. The context leads the first message of a new session.

| steer | resume | structured_output | usage | presets | reasoning | handover | models | placement |
|---|---|---|---|---|---|---|---|---|
| no | yes | prompted | tokens | all four | low to xhigh | index | listed | local |

Watching and taking over. The ACP session id is agy's conversation id (`session_id` in `thread_read`), so a person has two ways to see the thread:

- Live, while turns run: a herdr-core terminal following the thread's events, `hc run --bg --name view-<thread> -- bun ~/.agents/skills/omo-harness/scripts/cli.ts watch <thread> --follow`, then `hc attach view-<thread>`.
- In agy's own TUI, while the thread is idle: `agy --conversation <session_id>` shows every turn and can continue the conversation. Quit it before the next turn. agy's TUI and `agy acp` each save the whole conversation, so with both open the one that saves last drops the other's turns. A turn refuses to start, naming the TUI's pid, while an `agy` process holds the conversation open, and also when the process list cannot be read. A TUI opened while a turn runs cannot be refused: that turn carries a `notice` saying it may be missing from the conversation. The check reads `ps` for an `agy` process started with `--conversation`, `--resume` or `-r` and the session id, so a TUI that picked the conversation from its own menu, or an `agy` installed under another name, is not seen.

## claude

Three surfaces, in order: `sdk` (the Claude Agent SDK), `print` (one process per turn), `terminal` (the terminal bridge running `claude`). The first usable one is chosen at `thread_create` and recorded as the thread's `surface`; a thread created before surfaces existed runs on `print`.

### sdk

One `query()` of the Claude Agent SDK per runner, with a streamed prompt: each turn writes one user message and reads until its `result`. The SDK starts Claude Code through `spawnClaudeCodeProcess`, which this surface answers with the core's own child, so the process group and the turn's raw record are the core's, as on every other surface.

- The package is not part of the skill. It is loaded at run time from the folder `$OMO_HARNESS_CLAUDE_SDK` names, else from `~/.config/omo-harness/node_modules`. Without it `sdk` is unavailable with reason `sdk_not_installed`; a package outside the supported range `>=0.3.332 <0.4.0` is unavailable with reason `sdk_version_unsupported` naming its version; a folder whose package does not load or does not export `query`, `forkSession` and `startup` is unavailable with reason `sdk_unusable`; and `device(name).install()` installs the pinned version (`bun add --cwd ~/.config/omo-harness @anthropic-ai/claude-agent-sdk@0.3.332`). A `bins.claude` path is run instead of the SDK's own Claude Code (`pathToClaudeCodeExecutable`).
- Options: `cwd`, the thread env whole, `model`, `effort`, `resume`, `additionalDirectories`, `systemPrompt` (the `claude_code` preset with the context appended on every launch), `outputFormat` for `json_schema`, `extraArgs` from `extra_args`.
- Presets: `full-access` is `bypassPermissions`, `auto` is `auto`, `accept-edits` is `acceptEdits`, and `read-only` is `default`, not `plan`: measured on SDK 0.3.332, plan mode ran a `mkdir` through Bash without asking, while the default mode sends every call Claude Code cannot prove read-only to `canUseTool`. Whatever the mode leaves to ask reaches `canUseTool` and is answered at once from the approval table (`Bash` is `command`, `Edit`/`Write`/`MultiEdit`/`NotebookEdit` are `file_change`, `AskUserQuestion` is `question`, `ExitPlanMode` is `permission`, the rest `other`), each with a notice such as `declined command (read-only)`.
- Steer: a steer is pushed as a user message with priority `next` and a client uuid. Measured on SDK 0.3.332: a `next` message sent while a tool runs is folded into the running turn between tool rounds; Claude Code reports `command_lifecycle` `queued` then `started` for its uuid, and the turn's one `result` lists it in `user_message_uuids`. The steer is acked on either. Priority `now` is not used: it aborts the running turn (an empty `result` with `stop_reason` `tool_use`) and runs the message as a turn of its own, which is what `thread_interrupt` already does.
- A steer the turn's `result` does not name is still queued or already taken. It is cancelled with `cancelAsyncMessage(uuid)`; only a confirmed cancel hands it back to the core as the next turn; a cancel that answers false or fails is no confirmation. Otherwise its run is read into the same turn, which then ends at that run's `result`, with the notice `the steer ran after the turn's first answer, in the same turn`. If the stream ends before that run's `result`, the turn is an error, not the first answer. A message is delivered exactly once either way. `cancelAsyncMessage` exists at run time but is not declared in `sdk.d.ts`, so it is looked up on each query; a version without it takes the second branch.
- Live reconfigure: at the start of a turn whose model or level differs from the last applied, the runner calls `setModel` and `applyFlagSettings({ effortLevel })` on the live query; the process and session stay. `thread_set_model` only stores the value. Claude Code's `system/init` then names the resolved model, which the turn logs as a notice.
- Interrupt is `interrupt()`; the turn's `result` is then `error_during_execution`. An interrupt while the SDK loads or a setting is applied sends nothing.
- Cost: a result's `total_cost_usd` counts the whole Claude Code process, so a turn is charged what its own results added: `model_usage_since_last_result` when present, else the growth of the process total since the last result read; when that baseline is unknown (a resumed session's first result, a recovered turn) the turn carries no cost rather than the session's.
- The model list is read with `models()`, but names are not checked at create (`models: free`): the list lives in a started Claude Code, and create starts none.
- Fork is `forkSession(session, { dir: cwd })`; the fork is resumed by its new id. `harnesses({ account: true })` and the model list start Claude Code with `startup()`, read its answer to `initialize` (`accountInfo()`, `supportedModels()`) and close it without a prompt, so no turn is spent. A gateway or API key shows as `kind: "api_key"` with the variable it came from.
- A turn whose runner died is finished from its raw record when that holds the `result`, as in print mode.

| steer | resume | fork | structured_output | usage | presets | reasoning | handover | models | account | live_reconfigure | placement |
|---|---|---|---|---|---|---|---|---|---|---|---|
| yes | yes | yes | native | tokens+cost | all four | low to max | index | free | yes | yes | local |

### print

Claude Code in print mode. One process per turn.

```text
claude -p --output-format stream-json --verbose --model <model> [--effort <level>]
       [--resume <session>] <preset flags> [--add-dir <dir>]...
       [--append-system-prompt <context>] [--json-schema <schema>] [extra_args]
```

- The message is stdin. Output is one JSON record per line: hook lines, `system/init`, assistant and user messages, and a closing `result`.
- Resume: `--resume` with the session id from `system/init` or `result`.
- Presets: `full-access` is `--dangerously-skip-permissions`; the others are `--permission-mode auto`, `acceptEdits`, `default`. Read-only is `default`, not `plan`: plan mode runs a writing Bash call without asking (#36), while in the default mode a call Claude Code cannot prove read-only asks, and print mode has no one to answer, so it is denied.
- Context: `index`, through `--append-system-prompt` on every launch, because a resumed session does not keep the appendix of the launch that created it.
- An alias such as `opus` resolves to a full model id; the thread logs a `notice` naming the model that runs.
- A turn is an error when an assistant record carries an `error` code, when `result.is_error` is set, or when no `result` arrived.
- Usage includes cache reads and writes; `cost_usd` comes from `total_cost_usd`.

| steer | resume | structured_output | usage | presets | reasoning | handover | models | placement |
|---|---|---|---|---|---|---|---|---|
| no | yes | native | tokens+cost | all four | low to max | index | free | local |

Default model `opus`. A machine can have `claude` on PATH and still fail every turn with an authentication error; `available` in `harnesses()` does not show that. The harness takes whatever credentials its environment carries, so a gateway key passed through `connect({ env })` reaches it.

## codex

Four surfaces, tried in this order when a thread is created; the thread keeps the one it got.

| surface | what runs | usable when |
|---|---|---|
| `app-server` | the bundled bridge `scripts/src/bridges/codex-ws.ts`, joined to an app server already running on this machine | the control socket `$CODEX_HOME/app-server-control/app-server-control.sock` (default `~/.codex/...`) answers, the WebSocket upgrade and `initialize` succeed, and the client was not made with `connect({ env })` |
| `app-server-own` | `codex app-server` on stdio, owned by the runner | codex answers `initialize` over stdio; checked once per binary (path, size, mtime) and kept under the state folder |
| `exec` | `codex exec --json`, one process per turn | codex is installed |
| `terminal` | `codex --dangerously-bypass-approvals-and-sandbox --no-daemon` in a terminal | codex has `--no-daemon`; full-access only |

`app-server` refusals: `env_not_shared` (a running server is shared by all its clients, so a caller's own environment never reaches it), `no_running_server`, `handshake_failed` (with the server's own text, which is how an older server reads). omo-harness never starts, stops or updates a daemon.

### app-server and app-server-own

JSON-RPC 2.0 without the `jsonrpc` field: newline-delimited on stdio, one message per WebSocket text frame on the socket (the bridge converts). Requests: `initialize` then the `initialized` notification, `thread/start` (or `thread/resume` of the stored session), `turn/start`, `turn/steer` with `expectedTurnId`, `turn/interrupt`, `thread/fork`, `model/list`, `account/read`, `thread/turns/list` (`thread/read` with turns on a 0.14x server, which has no turn list).

- The message travels in `turn/start.input`. Model and effort ride every `turn/start`, so a model or reasoning change reaches the live conversation (`live_reconfigure`). Reasoning `off` is sent as `none`.
- Presets go on `thread/start` and `thread/resume`: `full-access` = `approvalPolicy: "never"`, `sandbox: "danger-full-access"`; `auto` = `on-request`, `workspace-write`, `approvalsReviewer: "auto_review"`; `accept-edits` = `on-request`, `workspace-write`; `read-only` = `on-request`, `read-only`. `add_dirs` become `sandbox_workspace_write.writable_roots`.
- Every request the server blocks on is answered at once by the approval table, with a notice: command and file-change approvals (`accept`/`decline`), permission requests (the asked permissions, or none), `item/tool/requestUserInput` and `mcpServer/elicitation/request` (always declined: no human). Any other request (a client tool call, a token refresh) has no answer a runner can give truthfully, so it is declined with a JSON-RPC error under every preset, noticed as `declined other (<preset>): no allow form`.
- Steer: `turn/steer` while the turn runs; the server's reply says applied, and an error queues the message as the next turn. An interrupt asked for before codex has named the turn is sent as soon as it does.
- Structured output: `turn/start.outputSchema`; the last final answer is parsed as JSON. codex sends it with `strict: true` (`strict_schema`), so a schema whose root is not an object or uses `anyOf`, with an object that is not closed (`additionalProperties: false`) or does not require every property, or with a composition keyword strict mode does not support (`allOf`, `not`, `dependentRequired`, `dependentSchemas`, `if`, `then`, `else`) is refused `invalid_arguments` at create and send, before a turn is spent on the provider's 400. The refusal follows codex's default of sending `strict: true`, whatever model provider codex is configured with, so a provider that ignores `strict` is refused the same schemas.
- Usage: the sum of `thread/tokenUsage/updated.last` over the turn (one entry per model call), cached input and cache writes counted apart.
- Context: `index`, as `developerInstructions` of `thread/start`.
- `extra_args` go on the `codex app-server` command line of `app-server-own`, and only `-c`/`--config`, `--enable`, `--disable` and `--strict-config` are taken: a subcommand or `--listen` would turn the runner's private server into something else. `app-server` takes none. Either is refused `invalid_arguments` at create.
- Recovery after a dead runner: the next runner resumes the thread and reads the claimed turn from the turn list. A finished turn gives its result; one still running on an attached server is followed to its end; otherwise the turn is `lost`.
- `harnesses({ account: true })` answers from `account/read` without a turn: `api_key`, `chatgpt` (with the plan), or `provider` when a configured model provider signs requests itself. `models()` answers from `model/list`; names are still passed to codex unchecked.

| surface | steer | resume | fork | structured_output | usage | presets | reasoning | handover | models | account | live_reconfigure |
|---|---|---|---|---|---|---|---|---|---|---|---|
| app-server, app-server-own | yes | yes | yes | native | tokens | all four | off to max | index | free (listed by `models()`) | yes | yes |

Recorded against codex 0.172.0; every field sent is also accepted by 0.144.

A fake app server for the conformance kit (`scripts/tests/support/fake-codex-app-server.ts`) records its facts by one rule. A "probe" fact says this process started and answered the handshake (with its started_at, so a leak is visible); a "launch" fact says this process opened a conversation. A pid with both is a runner, a pid with only a probe fact is a probe. The kit counts launch facts for C01, C03, C16 and C20 and uses both kinds only for its leftover and survivor checks, so nothing is counted twice. Each launch fact names the surface it served; the server writes the resume fact for a cut turn it hands back, and one settings fact per prompt.

### exec

```text
codex exec [--sandbox workspace-write|read-only] [--add-dir <dir>]... [resume <thread id>]
      --json --skip-git-repo-check [--output-schema <schema.json>] [-m <model>]
      [-c model_reasoning_effort="<level>"] [--dangerously-bypass-approvals-and-sandbox] [extra_args] -
```

- The message is stdin, through the trailing `-`.
- Resume: `exec resume <thread id>`. `--sandbox` and `--add-dir` go before `resume`, which rejects them after the subcommand.
- Presets: `full-access` adds `--dangerously-bypass-approvals-and-sandbox`; `auto` is `--sandbox workspace-write`; `read-only` is `--sandbox read-only`. `accept-edits` is not offered: codex would stop on an approval request nothing can answer.
- Reasoning `off` is sent as `none`.
- Context: `index`. codex has no appendix flag, so the context heads the first message, and only while the thread has no session.
- Structured output: `--output-schema` with the thread's `schema.json`, strict as on the app server (`strict_schema`). The answer is codex's last agent message parsed as JSON; if it does not parse, the turn ends as `error`.
- An `error` item is a warning codex continues after; only `turn.failed` fails a turn. Codex reports cached input inside input and reasoning inside output.

| steer | resume | structured_output | usage | presets | reasoning | handover | models | placement |
|---|---|---|---|---|---|---|---|---|
| no | yes | native | tokens | full-access, auto, read-only | off to max | index | free | local |

Default model `gpt-6-astra` on every surface; a server whose `model/list` lacks it needs `model` at create. A present binary may still be refused by its account: check `harnesses({ account: true })` on an app-server surface, or spend a turn on `exec`.

## omp

oh-my-pi in its line RPC mode. One process per runner.

```text
omp --mode rpc [--model <model>] [--thinking <level>] --approval-mode yolo|always-ask [--add-dir <dir>]...
    [--append-system-prompt <context>] [--resume <session file or id>] [extra_args]
```

- The message is a `prompt` frame on stdin; a steer is a `steer` frame.
- omp names its session only in replies to `get_state` and `get_session_stats`, so the driver asks `get_state` when the child is ready and again as each turn finishes. Resume is by session file, because an id prefix is looked up only in omp's default session folder.
- Context: `index`, through `--append-system-prompt` on every launch.
- Presets: `full-access` runs under `--approval-mode yolo`. The others run under `always-ask`, where omp asks before each tool call with a `select` titled `Allow tool: <tool>` (Approve, Approve <tool> for this session, Deny); the runner answers it by the approval table: `write`, `edit`, `multiedit`, `patch` and `notebook_edit` are a `file_change`, any other tool a `command`, and any other dialog a `question`, which is cancelled. omp raises no `permission` or `other` request, so the kit's approve clause (C17) is not claimed.
- A turn ends on `prompt_result` once the session settles. omp before version 18 sends `agent_end` instead, which also ends the turn. A prompt omp answers itself (`agentInvoked: false`) ends without a `prompt_result`.
- Structured output is prompted (see `references/prompting.md`). Model names go to omp's own fuzzy match.

| steer | resume | structured_output | usage | presets | reasoning | handover | models | placement |
|---|---|---|---|---|---|---|---|---|
| yes | yes | prompted | tokens+cost | all four | off to max | index | free | local |

Default model `anthropic/claude-opus-5-5`.

## omo

An omo session on a device of the account, this machine included, driven through the account relay. Nothing is installed on the device: the runner stays on this machine and every step is one short local `omo` command.

```text
omo remote devices --json
omo remote open <device> --project <cwd> --model <model> [--thinking <level>] --permission-preset <preset> [extra_args] --json
omo remote send <session> <message> --no-wait --json
omo remote sessions --device <device> --json        (every 3 s while the turn runs)
omo thread read <session> --json
omo remote interrupt|close|model <session> ... --json
```

- The message is an argument of `omo remote send`, which has no stdin form, so it is visible in this machine's process list while that command runs (`message_on_argv`).
- The relay has no waiting read, so the end of a turn is read from the sessions list every 3 s (`OMO_HARNESS_RELAY_POLL_MS`). The answer is then taken from the session's transcript.
- Without a device the thread runs on this machine, and `cwd` must be a folder here. With a device, `cwd` is a path on that device.
- Context: `native`. The parent pointer heads the first message only.
- Structured output is prompted. Usage is not reported.
- `thread_set_model` reaches the live session. `thread_set_reasoning` on a session that exists is refused: the relay sets the level only at open, so close and create again.
- A device the relay lists offline produces a `notice`; the turn keeps polling.
- With `connect({ tools: tool })` none of this runs: the thread is created and driven by your own thread tools, no runner exists here, and only a pointer is kept in `remotes/`.

| steer | resume | structured_output | usage | presets | reasoning | handover | models | placement |
|---|---|---|---|---|---|---|---|---|
| yes | yes | prompted | none | full-access, auto, accept-edits | off to max | native | free | relay |

Default model `anthropic/claude-opus-5-5`. `harnesses()` on a device reports the row `available` when the `omo` binary is here and the relay lists that device online.

## omo-compatible

A local process speaking the RPC wire omo, senpi and pi share. One process per runner.

```text
omo --mode rpc --model <model> [--thinking <level>] --permission-preset <preset>
    [--spawned-by <ancestry json> | --session <session file or id>] [extra_args]
```

- The binary is `omo`, else `senpi`, else `pi` on PATH; `bins["omo-compatible"]` names another.
- The process writes no ready frame, so the answer to a first `get_state` is the ready signal. The session file appears only in query replies.
- The message is a `prompt` frame with a `clientMessageId` of `<thread>-<turn>`. A steer is a `steer` frame. The turn ends on `agent_settled`; the answer and usage are then read with `get_last_assistant_text` and `get_session_stats`.
- Context: `native`. A fresh session gets `--spawned-by` naming the parent thread, and the parent pointer heads the first message.
- Started from inside an omo session it would exit 78 (`trust-load-mismatch`) while `PI_*`, `SENPI_*` and `OMO_*` are set, so those are removed from its environment.
- On another machine it runs like any process harness, with the skill installed there.

| steer | resume | structured_output | usage | presets | reasoning | handover | models | placement |
|---|---|---|---|---|---|---|---|---|
| yes | yes | prompted | tokens+cost | full-access, auto, accept-edits | off to max | native | free | local |

No fixed default model. With no `model`, the child runs that machine's own omo default: `defaultProvider/defaultModel` from `settings.json` in the agent dir `<binary> config agent-dir --json` names, read with the child's scrubbed environment. When either is unset (or the binary has no `config agent-dir`), create refuses `invalid_arguments` with reason `model_required`; pass `model` as `provider/id`. `models({ harness: "omo-compatible" })` lists `<binary> --list-models` as `provider/id`.

## Signing in without a browser

A machine reached over herdr-core or ssh has no browser and nobody at its keyboard. Check before you create a thread: `harness.device(name).harnesses({ account: true })` reads each harness's sign-in through its first available surface and costs no turn; a row without `account` has no such check, and only a turn tells. To sign a harness in, run its command on that machine. A key travels through a pipe or `connect({ env })`, never on a command line.

| Harness | Sign in headless | Check without a turn |
|---|---|---|
| `agy`, `agy-acp` | Run `agy` once in a terminal on that machine (herdr-core or `ssh -t`) and finish the Google sign-in at the address it prints | `agy models` lists models only when signed in |
| `claude` | A gateway or API key needs no sign-in: pass `ANTHROPIC_BASE_URL` with `ANTHROPIC_AUTH_TOKEN`, or `ANTHROPIC_API_KEY`, through `connect({ env })`. An account: `claude auth login`, then paste the code the browser shows | `claude auth status` exits 0 when signed in; its JSON `authMethod` names how |
| `codex` | `printenv OPENAI_API_KEY \| codex login --with-api-key` for a key; `codex login --device-auth` for a ChatGPT account (approve the code on another device). A custom provider in `config.toml` with `env_key` takes its key from `connect({ env })` | `codex login status` |
| `omp` | Provider keys through `connect({ env })`; an `oauth` provider needs `/login` once in an interactive `omp` on that machine | none |
| `omo` | `omo login --device --no-browser` on this machine, approved on another device; the relay reaches the other devices of the account | `omo whoami` |
| `omo-compatible` | The providers already set up for that binary on that machine (`omo setup` for omo) | none |

A row that reads signed in can still lose a turn when the account refuses it (a revoked key, an exhausted quota); `turn.error` names it. Sign in again rather than resend the message.
