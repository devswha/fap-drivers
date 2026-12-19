# The built-in harnesses

One section per driver in `scripts/src/drivers/`. Each says what surface of the harness is driven, the command line it builds, how a thread resumes, how omo's context reaches the child, the capability object, and the traps found while building it. An agent attached by a FAP spec file is described in `references/fap.md`.

Two shapes of driver exist. A print driver starts one process per turn and reads its output until it exits. An RPC driver starts one process per runner and talks to it in JSON frames on stdin and stdout; the process lives as long as the runner, and the next runner resumes the session from `session.json`.

How omo's context reaches a child depends on `handover`:

- `index`: one text with the parent session pointer, the memory index and the skill index, given as a system-prompt appendix where the CLI has one, else at the head of the first message.
- `skill-dir`: a `handover/` folder in the thread with one pointer skill per handed-over skill and a rule file, added to the harness's workspace.
- `native`: the harness has omo's skills and memory already, so only the parent pointer is handed over.

Every child loses an empty or missing `SSL_CERT_FILE` or `SSL_CERT_DIR` from its environment. Some agent hosts point them at empty stand-ins, and the harness then trusts no certificate.

Contents: agy, agy-acp, claude, claude-acp, codex, fx, omp, omo, omo-compatible, opencode, t3code, signing in without a browser.

## Interactive terminal

Use `terminal-interactive` only with someone watching the terminal. Check the selected harness's
`surfaces` for an available row with `capabilities.interactive_terminal` set to `true`. A create
must supply all three settings shown below. Automatic selection skips this surface.

```ts
const result = await fap.thread_create({
  harness: "agy",
  surface: "terminal-interactive",
  permission_preset: "full-access",
  requests: "wait",
  prompt: "Review the current diff.",
})
```

The terminal runs the bare `agy`, `claude` or `codex` command with the user's own settings.
This includes any permissions already granted and the agent's usual server selection. The bridge
adds no permission or daemon flags. Only use this surface where the host and person permit
`full-access`, since the bridge cannot enforce a lower ceiling or promise that the CLI will ask.
A request for a narrower preset fails. For a restricted review, use a surface that offers the
requested restrictions.

When hc reports a blocked terminal, the turn emits a notice with the terminal name. Review the
folder or tool request there. The bridge checks once per second for up to 600 checks per dialog.
It never answers a prompt or sends the task a second time. These native dialogs have no
`request_answer` ID. After a timeout, inspect the terminal before deciding what to do next.
A pre-existing busy turn is left alone. When the original terminal is gone, resume fails.

The CLI chooses its model, shown as `native` in the thread. Leave out model, reasoning, session
adoption, config, extra arguments, additional directories, checks and handed credentials. The
thread owns a new terminal and reuses it across turns. A terminal bridge reads responses from the
screen and offers prompted structured output. It reports neither token usage nor tool calls.

## agy

The default surface runs Antigravity's CLI in headless print mode. One process per turn.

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

Default model `gemini-4-neon-high`. `models()` runs `agy models` and parses its `id<TAB>label` rows; if that fails with an unsupported-location error (`User location is not supported...`), the refusal sets `details.region_blocked: true` and explains the IP location restriction, and print turns ending with that error carry `error_kind: "region_blocked"` with an actionable `next_action` instead of asking you to re-authenticate.

## agy-acp

agy's Agent Client Protocol server, run by the generic ACP wire (`scripts/src/wire/acp/`, see the "speaks ACP" part of `fap.md`) from a spec of its own (`scripts/src/drivers/agy-acp.ts`). One process per runner, ACP v1 only.

```text
AGY_CLI_DISABLE_AUTO_UPDATE=1 agy acp --disable-telemetry [--dangerously-skip-permissions] [--log-file <thread folder>/agy-acp.log] [--add-dir <dir>]... [extra_args]
```

- Session: `session/new` or `session/resume` with the stored session id, then the model and reasoning level through `session/set_config_option` (`model`, `thought_level`), or `session/set_model` for a model id only agy's `models` list names, and `session/set_mode` for the preset. A turn is one `session/prompt`; its reply carries `stopReason` and usage. An image block goes as ACP's `image`.
- Events: every `session/update` becomes an event of the entity vocabulary, as on any ACP agent.
- Interrupt: `session/cancel`; the turn ends `interrupted`.
- Presets: `full-access` is `--dangerously-skip-permissions`; `auto`, `accept-edits` and `read-only` are agy's modes `auto`, `accept-edits` and `plan`. What the mode leaves to ask arrives as a permission `request` answered by a caller or, at once, by the preset through the approval table, with its notice: under `accept-edits` a file change is allowed once and a command declined (`declined command (accept-edits): uname -s`).
- Backend failure: agy reports a refused request, region block, or exhausted quota as one message chunk, `\n⚠ <message>\n`, then ends the prompt `end_turn`. Such a chunk closing the turn ends it `error` with the verbatim message (and when the message reports an unsupported location/region, adds `error_kind: "region_blocked"` and `next_action`).
- Context: `index`. The context leads the first message of a new session.

| steer | resume | structured_output | usage | presets | reasoning | handover | models | placement |
|---|---|---|---|---|---|---|---|---|
| no | yes | prompted | tokens | all four | low to xhigh | index | listed | local |

Watching and taking over. The ACP session id is agy's conversation id (`session_id` in `thread_read`), so a person has two ways to see the thread:

- Live, while turns run: a herdr-core terminal following the thread's events, `hc run --bg --name view-<thread> -- bun ~/.agents/skills/fap-drivers/scripts/cli.ts watch <thread> --follow`, then `hc attach view-<thread>`.
- In agy's own TUI, while the thread is idle: `agy --conversation <session_id>` shows every turn and can continue the conversation. Quit it before the next turn. agy's TUI and `agy acp` each save the whole conversation, so with both open the one that saves last drops the other's turns. A turn refuses to start, naming the TUI's pid, while an `agy` process holds the conversation open, and also when the process list cannot be read. A TUI opened while a turn runs cannot be refused: that turn carries a `notice` saying it may be missing from the conversation. The check reads `ps` for an `agy` process started with `--conversation`, `--resume` or `-r` and the session id, so a TUI that picked the conversation from its own menu, or an `agy` installed under another name, is not seen.

## claude

Three automatic surfaces, in order: `sdk` (the Claude Agent SDK), `print` (one process per turn), `terminal` (the terminal bridge running `claude`). The first usable one is chosen at `thread_create` and recorded as the thread's `surface`; a thread created before surfaces existed runs on `print`.

### sdk

One `query()` of the Claude Agent SDK per runner, with a streamed prompt: each turn writes one user message and reads until its `result`. The SDK starts Claude Code through `spawnClaudeCodeProcess`, which this surface answers with the core's own child, so the process group and the turn's raw record are the core's, as on every other surface.

- The package is not part of the skill. It is loaded at run time from the folder `$FAP_DRIVERS_CLAUDE_SDK` names, else from `~/.config/fap-drivers/node_modules`. Without it `sdk` is unavailable with reason `sdk_not_installed`; a package outside the supported range `>=0.3.332 <0.4.0` is unavailable with reason `sdk_version_unsupported` naming its version; a folder whose package does not load or does not export `query`, `forkSession` and `startup` is unavailable with reason `sdk_unusable`; and `device(name).install()` installs the pinned version (`bun add --cwd ~/.config/fap-drivers @anthropic-ai/claude-agent-sdk@0.3.353`). A `bins.claude` path is run instead of the SDK's own Claude Code (`pathToClaudeCodeExecutable`).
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
       [--resume <session> [--fork-session]] <preset flags> [--add-dir <dir>]...
       [--append-system-prompt <context>] [--json-schema <schema>] [extra_args]
```

- The message is stdin. Output is one JSON record per line: hook lines, `system/init`, assistant and user messages, and a closing `result`.
- Resume: `--resume` with the session id from `system/init` or `result`.
- Fork happens at launch: the fork stores the source's session marked `fork`, and its first launch is `--resume <source> --fork-session`, which copies the conversation into a new session; the session that launch names is the fork's from then on. A source with no session yet is refused `unsupported`.
- Presets: `full-access` is `--dangerously-skip-permissions`; the others are `--permission-mode auto`, `acceptEdits`, `default`. Read-only is `default`, not `plan`: plan mode runs a writing Bash call without asking (sisyphuslabs/omo-harness-skill#36), while in the default mode a call Claude Code cannot prove read-only asks, and print mode has no one to answer, so it is denied.
- Context: `index`, through `--append-system-prompt` on every launch, because a resumed session does not keep the appendix of the launch that created it.
- An alias such as `opus` resolves to a full model id; the thread logs a `notice` naming the model that runs.
- A turn is an error when an assistant record carries an `error` code, when `result.is_error` is set, or when no `result` arrived.
- Usage includes cache reads and writes; `cost_usd` comes from `total_cost_usd`.

| steer | resume | fork | structured_output | usage | presets | reasoning | handover | models | placement |
|---|---|---|---|---|---|---|---|---|---|
| no | yes | yes | native | tokens+cost | all four | low to max | index | free | local |

Default model `opus`. A machine can have `claude` on PATH and still fail every turn with an authentication error; `available` in `harnesses()` does not show that on `print`/`terminal`. The harness takes whatever credentials its environment carries, so a custom gateway or API key passed through `connect({ env })` (`ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`, or `ANTHROPIC_API_KEY`) reaches every turn.

## claude-acp

Claude Code through `claude-agent-acp` (0.113.0), a built-in spec on the generic ACP wire (`scripts/src/drivers/claude-acp.json`). It is not installed by the skill: put `claude-agent-acp` on the machine's `PATH` (`npm i -g @agentclientprotocol/claude-agent-acp@0.113.0`); it signs in as Claude Code does on that machine.

- Surfaces: `acp-v1` and `acp-v2`; a create asks for v2 with `surface: "acp-v2"`.
- Presets: claude-agent-acp's own modes. `full-access` is `bypassPermissions`, `accept-edits` is `acceptEdits`, `auto` is `auto`, and `read-only` is `default`, not `plan`, for the reason given under claude's `sdk` surface: in `default` every call Claude Code cannot prove read-only becomes a permission request the preset declines.
- Reasoning: `low`, `medium`, `high`, `xhigh`, `max`. The capabilities are what the agent answers to `initialize`.

Gemini CLI and Codex (through `codex-acp`) speak ACP too. They ship as tested example spec files in `scripts/examples/acp/`, not as built-ins: copy one into `~/.config/fap-drivers/drivers/`. OpenCode is a built-in (`opencode`, below).

The Codex default is the built-in `codex` harness (below), which talks to the Codex app server itself. The `codex-acp` example is an explicit opt-in for driving Codex over ACP. Its `codex-acp` command is the one from `@agentclientprotocol/codex-acp` (the recorded wire is 2.13.0), which starts its own Codex app server from a codex it bundles and translates ACP to it. `@zed-industries/codex-acp` is deprecated.

## codex

Four automatic surfaces run in this order. A thread keeps the selected surface.

| surface | what runs | usable when |
|---|---|---|
| `app-server` | the bundled bridge `scripts/src/bridges/codex-ws.ts`, joined to an app server already running on this machine | the control socket `$CODEX_HOME/app-server-control/app-server-control.sock` (default `~/.codex/...`) answers, the WebSocket upgrade and `initialize` succeed, and the client was not made with `connect({ env })` |
| `app-server-own` | `codex app-server` on stdio, owned by the runner | codex answers `initialize` over stdio; checked once per binary (path, size, mtime) and kept under the state folder |
| `exec` | `codex exec --json`, one process per turn | codex is installed |
| `terminal` | `codex --dangerously-bypass-approvals-and-sandbox --no-daemon` in a terminal | codex has `--no-daemon`; full-access only |

`app-server` refusals: `env_not_shared` (a running server is shared by all its clients, so a caller's own environment never reaches it), `no_running_server`, `handshake_failed` (with the server's own text, which is how an older server reads). omo-harness never starts, stops or updates a daemon.

### app-server and app-server-own

JSON-RPC 2.0 without the `jsonrpc` field: newline-delimited on stdio, one message per WebSocket text frame on the socket (the bridge converts). Requests: `initialize` then the `initialized` notification, `thread/start` (or `thread/resume` of the stored session), `turn/start`, `turn/steer` with `expectedTurnId`, `turn/interrupt`, `thread/fork`, `thread/name/set`, `model/list`, `account/read`, `thread/turns/list` (`thread/read` with turns on a 0.14x server, which has no turn list).

- Title: a `name` given to `thread_create`, or a later `thread_rename`, becomes the Codex thread's name through `thread/name/set { threadId, name }`, sent as soon as `thread/start` or `thread/resume` answers, before the turn starts (codex 0.177 names a thread with no turns, signed out included). A rename is stored and reaches the next runner's opening, so a turn already running is never touched. The `info` event it is told in, once the turn succeeds, keeps later runners from setting it again; a refusal is a `notice`, and neither the turn nor the rename fails. A thread with no `name` keeps Codex's own name.

- Attachments and media: a `resource_link` to a local file goes by its media type in `turn/start.input` and `turn/steer.input`. Video becomes one `mention { name: "Video Understanding", path: "app://connector_openai_video_tool" }` a turn plus a text item naming the path; the model then calls `video_understanding.get_metadata` on the path (Codex uploads the original through the tool's `openai/fileParams`) and `video_understanding.video_view` for the windows it wants. Before the first video turn of a child the driver asks `mcpServerStatus/list { threadId, serverName: "codex_apps", connectorId }`; a thread that lists no `video_understanding.video_view` (or does not answer in 20 s) has the turn refused `content_unsupported`. Images go as `localImage { path }`, audio as `localAudio { path }`, other files as their URL in text. Inline `image` (JPEG, PNG, WebP) and `audio` blocks still go as `data:` URLs. `exec` and `terminal` take no image or audio blocks; they get attachment links as text.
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
codex exec [--sandbox workspace-write|read-only] [--add-dir <dir>]... [resume|fork <thread id>]
      --json --skip-git-repo-check [--output-schema <schema.json>] [-m <model>]
      [-c model_reasoning_effort="<level>"] [--dangerously-bypass-approvals-and-sandbox] [extra_args] -
```

- The message is stdin, through the trailing `-`.
- Resume: `exec resume <thread id>`. `--sandbox` and `--add-dir` go before `resume`, which rejects them after the subcommand.
- Fork happens at launch: a fork's first launch is `exec fork <source thread id>` in place of `resume`, with the same flags, and the thread codex names in that launch is the fork's from then on.
- Presets: `full-access` adds `--dangerously-bypass-approvals-and-sandbox`; `auto` is `--sandbox workspace-write`; `read-only` is `--sandbox read-only`. `accept-edits` is not offered: codex would stop on an approval request nothing can answer.
- Reasoning `off` is sent as `none`.
- Title: `codex exec` has no way to name a session, so `name` and `thread_rename` stay fap-drivers names and nothing is sent to codex; the same holds on `terminal`.
- Context: `index`. codex has no appendix flag, so the context heads the first message, and only while the thread has no session.
- Structured output: `--output-schema` with the thread's `schema.json`, strict as on the app server (`strict_schema`). The answer is codex's last agent message parsed as JSON; if it does not parse, the turn ends as `error`.
- An `error` item is a warning codex continues after; only `turn.failed` fails a turn. Codex reports cached input inside input and reasoning inside output.

| steer | resume | fork | structured_output | usage | presets | reasoning | handover | models | placement |
|---|---|---|---|---|---|---|---|---|---|
| no | yes | yes | native | tokens | full-access, auto, read-only | off to max | index | free | local |

To set Codex defaults for this machine, create `~/.config/fap-drivers/codex.json` outside the skill checkout.

```json
{
  "default_model": "my-model",
  "model_provider": "my_provider"
}
```

Both fields are optional. A model passed to `thread_create` takes precedence. Use a provider name registered in Codex's `config.toml` and keep credentials there or in its credential helper. A shared server must already know the provider. The driver selects it per thread and leaves other clients' defaults alone. Remove the file to restore the built-in defaults for new threads.

Default model `gpt-6-astra` on every surface; a server whose `model/list` lacks it needs `model` at create. A present binary may still be refused by its account: check `harnesses({ account: true })` on an app-server surface, or spend a turn on `exec`. Gateway or proxy credentials travel via `OPENAI_API_KEY` (and `OPENAI_BASE_URL` or a custom provider `env_key` in `config.toml`) passed through `connect({ env })`.

## fx

Install [Vercel Labs fx](https://github.com/vercel-labs/fx) and check that `fx ask --help` lists `--stream-events`. If another program owns that name, pass `bins: { fx: "/absolute/path/to/fx" }` to `connect`.

Each turn starts `fx ask --stream-events` with the prompt on stdin. FAP passes `--full-access` by default or `--auto` for `permission_preset: "auto"`. The first prompt carries the handover index. A later turn uses `--resume` with the saved FX session ID. Leave session saving enabled. Interrupt is supported, steering is not.

Omit `model` to use the FX default. Explicit model IDs pass through unchanged, including slashes. For a [custom connection](https://fx.sh/docs/configure-fx/custom-model-connections), configure its name, protocol, base URL and authentication in FX first. For example, if the connection reads a bearer token from `MODEL_KEY` and defines a `medium` effort for the model, use the same client for create and send.

```ts
const fap = connect({ secrets: { MODEL_KEY: token } })
const made = await fap.thread_create({
  harness: "fx",
  extra_args: ["--provider", "my-connection"],
  model: "my-model",
  reasoning: "medium",
  prompt: "Which test covers session resume?",
})
```

FX validates `--effort` against the selected model's `reasoning_efforts`. It streams tool starts and completions. The final result supplies token counts and `final_output`. Earlier assistant text in `output` can include partial work. Structured output uses FAP's prompted schema.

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

An omo session on a device of the account, this machine included, driven through the account relay with omo's own SDKs, loaded in the runner from the omo this machine runs (5.1.83 or later). Nothing is installed on the device: the runner stays on this machine.

```text
devices.list (omo SDK) + list({ all_scope }).devices   the account's devices and who is connected
create({ device, cwd, model, reasoning, permission_preset, idempotency_key })
read({ thread: <device>/<session> })                    before each send: the turn's baseline
send({ thread: <device>/<session>, text, idempotency_key })
list({ all_scope })                                     (every 3 s while the turn runs)
read({ thread: <device>/<session> [, after] })
interrupt | close | set_model({ thread: <device>/<session>, ... })
```

- Every step that changes the session (open, send, steer, interrupt) is recorded by the runner in the turn's `steps.ndjson`: its idempotency key and the session's baseline before the call, omo's typed answer after it. Refusals are omo's typed failures (`code`, `message`, `next_action`).
- An answer is taken only when the read proves the turn's own message is there: after the send's item floor where omo's reads name items durably (`ITEM_FLOOR_SINCE`, not yet released), else when the newest tail holds more user items with the turn's text than before the send, from the same whole source. Otherwise the turn keeps waiting and ends in error, never with an earlier turn's answer.
- A runner killed while its send was on the way leaves the key with no answer. Below the release with durable item ids nothing tells that send's item from an earlier one, so the next runner ends the turn `lost`, records `delivery_unknown` and does not send it again. With item ids it looks after the floor; it sends again under the same key only from the release that deduplicates a repeated key from a new process (`KEYED_RESEND_SINCE`).
- A thread created with `extra_args` opens its session with `omo remote open ... <extra_args>`, since the SDK's `create` takes no free arguments; an omo without the SDKs is refused.
- The SDK has no waiting read yet, so the end of a turn is read from the thread listing every 3 s (`FAP_DRIVERS_RELAY_POLL_MS`) until omo's `threads.wait` ships. The answer is then taken from the session's transcript.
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
    [--spawned-by <ancestry json> | --session <session file or id> | --fork <session file or id>] [extra_args]
```

- The binary is `omo`, else `senpi`, else `pi` on PATH; `bins["omo-compatible"]` names another.
- The process writes no ready frame, so the answer to a first `get_state` is the ready signal. The session file appears only in query replies.
- The message is a `prompt` frame with a `clientMessageId` of `<thread>-<turn>`. A steer is a `steer` frame. The turn ends on `agent_settled`; the answer and usage are then read with `get_last_assistant_text` and `get_session_stats`.
- Context: `native`. A fresh session gets `--spawned-by` naming the parent thread, and the parent pointer heads the first message.
- Fork happens at launch: a fork's first child starts with `--fork <source session>` in place of `--session`, and the session its `get_state` answer names is the fork's from then on.
- Started from inside an omo session it would exit 78 (`trust-load-mismatch`) while `PI_*`, `SENPI_*` and `OMO_*` are set, so those are removed from its environment.
- On another machine it runs like any process harness, with the skill installed there.

| steer | resume | fork | structured_output | usage | presets | reasoning | handover | models | placement |
|---|---|---|---|---|---|---|---|---|---|
| yes | yes | yes | prompted | tokens+cost | full-access, auto, accept-edits | off to max | native | free | local |

No fixed default model. With no `model`, the child runs that machine's own omo default: `defaultProvider/defaultModel` from `settings.json` in the agent dir `<binary> config agent-dir --json` names, read with the child's scrubbed environment. When either is unset (or the binary has no `config agent-dir`), create refuses `invalid_arguments` with reason `model_required`; pass `model` as `provider/id`. `models({ harness: "omo-compatible" })` lists `<binary> --list-models` as `provider/id`.

## opencode

OpenCode through `opencode acp` (1.19.6), a built-in spec on the generic ACP wire (`scripts/src/drivers/opencode.json`). It is not installed by the skill: put `opencode` on the machine's `PATH` (`npm i -g opencode-ai`). A spec copied earlier from `scripts/examples/acp/opencode-acp.json` keeps working under its own id, `opencode-acp`.

- Surface: `acp-v1`. The capabilities are what the agent answers to `initialize`: resume, load, fork, list and close of sessions.
- Presets: OpenCode's own modes, set through its `mode` option. `full-access` is `build` and `read-only` is `plan`. OpenCode has no mode for `auto` or `accept-edits`, so those are not offered.
- Models: OpenCode's `model` option lists them as `provider/model`, its free `opencode/*` models among them.
- Its database: when a probe fails with "Database is not empty and has no session table", leave OpenCode's own database alone and give the agent a fresh data folder, the same one on every call: `XDG_DATA_HOME` set to a new empty folder and `OPENCODE_DB=opencode.db` in a spec's `env` (the `probe_failed` row's `next_action` says the same).

## t3code

T3 Code driven through the MCP server it gives outside agents (`/mcp`, streamable HTTP, protocol 2025-06-18), on any provider T3 runs: Codex, Claude, Cursor, Grok, Kiro, OpenCode, omo and the rest. One surface, `mcp`, attached to the T3 Code server running on the thread's machine; T3 Code 0.1.13 or later. The runner's child is a bundled bridge (`scripts/src/drivers/t3code/bridge.ts`) that holds one MCP session and speaks newline-delimited JSON with the runner; the turn itself runs in the T3 server.

- The server is found the way T3's own `t3` command finds it: `$T3CODE_HOME/userdata/server-runtime.json` (else `~/.t3/`), believed only while its process is alive. No port is assumed.
- Sign-in, with nobody at the keyboard: `t3 auth session issue --ttl 5m --json` gives a short owner session, which approves an MCP client through T3's OAuth endpoints (`register`, `approval`, `decision`, `token` with PKCE) at the highest access offered; the owner session is revoked at once. The bearer token (30 days) is kept in one 0600 file, `<state>/t3code/<hash of the origin>.json`, used until the server answers 401, then replaced once. It is never on an argv, in a child's environment, in a thread file or in a log. Where approval is not offered (a managed ceiling, an older server), `t3 auth session issue --subject mcp-client` stands in, held to approval-required, so only `read-only` runs.
- A model is `<provider instance>/<model id>`, as `models()` lists it from `orchestrator_capabilities` (`omo/anthropic/claude-sonnet-5-5`, `claudeAgent/claude-opus-5-5`). With no model the thread runs `default`, T3 Code's own choice: a launch names no model, and a later turn, or a fork, keeps the model the T3 thread holds; a reasoning level then needs a named model. T3 lists at most eight models of a large catalog unless searched, so `models` is `free`: thread_create checks the named model exactly by searching for it, and refuses `model_not_found` or `model_ambiguous`. A name without a provider, set later with thread_set_model, stays on the thread's provider and T3 judges it at the next turn.
- Reasoning: the level is the value of that model's own option that holds the level's name (codex `reasoningEffort`, claudeAgent `effort`, antigravity `thought_level`, omo `thinking`), found by its values, never by a table of providers. A model without such a value refuses the level at create. T3 takes model options as a list of `{ id, value }`, answers a configure with a sequence number whatever it made of it, and falls back to its default provider for a selection it cannot resolve, so every selection the driver writes (at launch and before a turn) is read back, and a thread that does not hold it fails the turn with `selection_not_applied` naming what it holds.
- Presets map to T3 runtime modes: `full-access` to `full-access`, `auto` to `auto`, `accept-edits` to `auto-accept-edits`, `read-only` to `approval-required`, cut at create to the modes the provider lists and the sign-in's access; any other is refused `unsupported` with the list.
- A turn: the first launches a T3 thread (`t3_thread_launch`, titled with the thread's name) in the T3 project whose folder holds the thread's cwd, registering one when none does; every later turn is `t3_thread_send` to that thread, after `t3_thread_configure` when the model or level changed and `t3_thread_update` rename when the thread was renamed. Each write carries a clientRequestId made from the thread and turn ids, so a write whose answer was lost is sent once more as the same write and T3 starts nothing twice.
- Following a turn: `t3_thread_wait` on that run, always by its run id (measured: a wait without one answered for a queued run just cancelled while the first still ran), then `t3_thread_read` view `activity` from the last settled position. Items become events: `assistant_message` text (whole messages; T3 gives no deltas), `reasoning` thinking, `command_execution`, `dynamic_tool`, `file_change` and searches as tool_start and tool_end, `todo_list` as a plan, `error` as a notice whose text, with the T3 thread's link, is a failed turn's error (the only reason T3 gives an MCP client; "could not start" is often the model's context window), `run_interrupt_request` as a notice.
- Steer: `t3_thread_send` mode `steer`; T3's answer `delivery: "steered"` on the running run acknowledges it, anything else queues it as the next turn. thread_interrupt is `t3_thread_interrupt` on the running run.
- Structured output: `outputSchema` on the launch or send, read back as `output` from `t3_thread_wait` (`untilOutput`); a run that returns none is an error.
- Fork: `t3_thread_transfer` fork copies the source T3 thread into a new one with the same setup; the fork's first message is its first send.
- thread_close archives the T3 thread (`t3_thread_organize`); a forced close interrupts the running turn first, as for every harness.
- Questions: a question the agent asks (`t3_pending_request`) is a request event of the running turn, answered with request_answer (an option id, a text, or answers keyed by question id); the thread's preset declines it when nobody answers, and T3 is then told no answers. A permission approval cannot be answered over MCP (T3's tool says so), so a turn that waits on one ends `error` with `error_kind: "t3_approval_required"` and the T3 thread's link: approve or deny it in T3 Code, then send again. Under `full-access` T3 asks for none.
- Recovery after a dead runner: the run is read from the bridge's own answer in the turn's record, then followed on the server to its end: a turn whose runner died is collected, never sent again.
- Loop guard: an agent in a T3 thread can call this harness again, and T3 starts it from its own server, so `FAP_DRIVERS_THREAD` never reaches it; T3 gives it `T3CODE_THREAD_ID` instead. Each launch records how many t3code hops lead to its T3 thread (`<state>/t3code/lineage/`, removed at close), and a create from a T3 thread 3 hops deep is refused `unsupported` with `details.reason: "lineage_too_deep"`. A T3 thread this harness did not start counts as 0. The record lives in this machine's state folder, so only chains that share that folder are counted.
- `usable()` answers `no_running_server`, `sign_in_refused` or `t3_too_old` with a next action, and a create on such a machine is refused `unsupported` with that reason in `details.surfaces`; no call waits past its deadline. A client made with `connect({ env })` cannot use the surface (`env_not_shared`), as for every shared server. `extra_args` are refused.
- `harnesses({ account: true })` reads the stored sign-in: `oauth` or `session` and its access; `account_logout({ harness: "t3code" })` revokes the OAuth token (`/oauth/mcp/revoke`) or `mcp-client` session (`t3 auth session revoke`) on the server and removes the grant file.
- One direction only: this harness drives T3 Code's threads. T3 Code driving threads of another harness is not this driver; an ACP client reaches them through `cli.ts acp` (`references/sdk.md` section 11).

| surface | steer | resume | fork | structured_output | usage | presets | reasoning | handover | models | account | live_reconfigure |
|---|---|---|---|---|---|---|---|---|---|---|---|
| mcp | yes | yes | yes | native | none | all four, cut per provider and sign-in | minimal to max, per model | native | free (listed by `models()`, checked at create) | yes | yes |

Why each: steer, T3 answers whether the running run took it; resume, the T3 thread is the session; fork, `t3_thread_transfer`; native output, T3 holds the run to the schema; usage `none`, T3 reports no tokens to an MCP client; handover `native`, T3 runs each provider with that provider's own skills and memory on this machine; live reconfigure, the bridge sets a changed model or level on the T3 thread before the next send, in the same conversation.

Recorded against T3 Code 0.1.13 (`scripts/tests/fixtures/wire/t3code-*.ndjson`). The stand-in server the tests and the conformance kit use is `scripts/tests/support/fake-t3-server.ts`, with `fake-t3-cli.ts` as the `t3` command.

## Signing in without a browser

A machine reached over herdr-core or ssh has no browser and nobody at its keyboard. Check before you create a thread: `fap.device(name).harnesses({ account: true })` reads each harness's sign-in through its first available surface and costs no turn; a row without `account` has no such check, and only a turn tells. To sign a harness in, run its command on that machine. A key travels through a pipe or `connect({ env })`, never on a command line.

| Harness | Sign in headless | Check without a turn | 1-turn smoke check |
|---|---|---|---|
| `opencode` | Run `opencode auth login` on that machine, or name a provider whose key is in OpenCode's own config; the free `opencode/*` models need no sign-in | No account read; `harnesses()` probes `initialize` without a turn | `thread_create({ harness: "opencode", prompt: "Reply OK." })` |
| `agy`, `agy-acp` | Run `agy` once in a terminal on that machine (herdr-core or `ssh -t`) and finish the Google sign-in at the address it prints | `agy models` lists models only when signed in and hosted in a supported IP region | `thread_create({ harness: "agy", prompt: "Reply OK." })` (or `"agy-acp"`) |
| `claude` | A gateway or API key needs no sign-in: pass `ANTHROPIC_BASE_URL` with `ANTHROPIC_AUTH_TOKEN`, or `ANTHROPIC_API_KEY`, through `connect({ env })`. An account: `claude auth login`, then paste the code the browser shows | `claude auth status` exits 0 when signed in; its JSON `authMethod` names how | `thread_create({ harness: "claude", prompt: "Reply OK." })` |
| `claude-acp` | Put `claude-agent-acp` on `PATH` and pass `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY` via `connect({ env })`, or sign in via `claude auth login` | `claude auth status` (inherits Claude Code auth/gateway env) | `thread_create({ harness: "claude-acp", prompt: "Reply OK." })` |
| `codex` | `printenv OPENAI_API_KEY \| codex login --with-api-key` for a key; `codex login --device-auth` for a ChatGPT account (approve the code on another device). A custom provider in `config.toml` with `env_key` or `OPENAI_BASE_URL` takes its key from `connect({ env })` | `codex login status` | `thread_create({ harness: "codex", prompt: "Reply OK." })` |
| `omp` | Provider keys through `connect({ env })`; an `oauth` provider needs `/login` once in an interactive `omp` on that machine | none | `thread_create({ harness: "omp", prompt: "Reply OK." })` |
| `omo` | `omo login --device --no-browser` on this machine, approved on another device; the relay reaches the other devices of the account | `omo whoami` | `thread_create({ harness: "omo", prompt: "Reply OK." })` |
| `omo-compatible` | The providers already set up for that binary on that machine (`omo setup` for omo) | none | `thread_create({ harness: "omo-compatible", prompt: "Reply OK." })` |
| `t3code` | Nothing per thread: the first call signs in through `t3 auth session issue` as the machine's owner, which needs a T3 Code server running there (the desktop app or `t3 serve`) | `harnesses({ account: true })` reads the stored sign-in and its access | `thread_create({ harness: "t3code", prompt: "Reply OK." })` |

A row that reads signed in can still lose a turn when the account refuses it (a revoked key, an exhausted quota); `turn.error` names it. Sign in again rather than resend the message.
