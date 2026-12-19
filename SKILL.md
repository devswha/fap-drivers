---
name: omo-harness
description: "Runs another coding harness as a background child, on this machine or another one, with the calls of omo's thread tools (thread_create, thread_send, thread_read, thread_interrupt, thread_close). Harnesses: agy (Antigravity CLI, Gemini Neon), claude (Claude Code), codex (OpenAI Codex CLI), omp (oh-my-pi), omo (an omo session on any device of the account), omo-compatible (omo, senpi or pi in RPC mode) and t3code (a T3 Code thread on any provider T3 runs), plus any agent attached through FAP. Use it whenever a task should go to another model, CLI or machine; for frontend work handed to agy (UI, pages, components, styling, layout, animation, visual polish); for boilerplate, scaffolding and mechanical edits across files; when you want a typed report back from a child; or when the user names agy, Antigravity, Neon or another of these harnesses. You settle the contract, the child builds, you verify. Not for work whose design is still open."
---

# omo-harness

This skill starts another coding agent as a thread that runs in the background, here or on another machine. You create the thread, keep working, get woken when its turn ends, read what it did, and send the next message. Every call answers `{ kind: "ok", ... }` or `{ kind: "error", error: { code, message, next_action?, details? } }` and never throws for a refusal. Act on `next_action`.

The interface is called FAP. `references/fap.md` describes it, and how another agent attaches to it.

## When to hand work to a child

Hand over work whose shape you can write down: an implementation behind an interface you defined, a page or component against tokens you named, a mechanical change across files, a script with a known input and output, the same check on another machine. Keep work whose requirements are still open: architecture, a data model, a protocol, concurrency, security, a migration. A child writes plausible code there with faults a quick read misses.

The split is fixed:

1. You settle the contract: types, signatures, file list, the commands that must pass. If you cannot write it yet, the task is not ready to hand over.
2. The child builds to it.
3. You verify. Its report says where to look; it is never the evidence.

## The harnesses

| id | Good for | Surfaces, in the order create tries them | Steer a running turn | Structured output | Presets | Message travels |
|---|---|---|---|---|---|---|
| `agy` | Frontend, visual work, simple builds; default `gemini-4-neon-high` | `default` | no | native | all four | stdin |
| `agy-acp` | agy with live text, thinking and tool events, and a conversation a person can open in agy's own TUI while the thread is idle | `default` | no | prompted | all four | ACP frame on stdin |
| `claude` | Code in a real repository; default `opus` | `sdk` (Agent SDK), `print`, `terminal` | yes on `sdk` | native | all four; `full-access` on `terminal` | SDK stream, else stdin |
| `codex` | Code; default `gpt-6-astra` | `app-server` (a running server), `app-server-own`, `exec`, `terminal` | yes on both app-server surfaces | native | all four on app-server; `full-access`, `auto`, `read-only` on `exec`; `full-access` on `terminal` | JSON-RPC on stdio or the server's socket, else stdin |
| `omp` | Code with any `provider/model` | `default` | yes | prompted | all four | RPC frame on stdin |
| `omo` | An omo session with omo's own skills and memory, on any device of the account | `default` | yes | prompted | `full-access`, `auto`, `accept-edits`, `read-only` | in process (omo's thread SDK), or your thread tools |
| `omo-compatible` | omo, senpi or pi as a local process | `default` | yes | prompted | `full-access`, `auto`, `accept-edits`, `read-only` | RPC frame on stdin |
| `t3code` | A thread in T3 Code on any provider it runs (Codex, Claude, Cursor, Grok, OpenCode, omo and others); needs T3 Code running on that machine; model `<provider>/<model>`, default T3's own | `mcp` (the running T3 Code server) | yes | native | all four, cut to the provider and the sign-in | T3 MCP call over loopback HTTP |

The presets are `full-access` (the default), `auto`, `accept-edits` and `read-only`. A preset, a reasoning level or a steer the harness lacks is refused with `unsupported` and lists what is supported. `harnesses()` returns each harness's surfaces and whether each one is on that machine; a row's capabilities are its first available surface's. `harnesses({ account: true })` adds each row's sign-in, read through that surface without a turn. A thread keeps the surface create chose; `thread_create({ surface })` forces one. Per-harness detail: `references/harnesses.md`.

## One worked call

In a `js` eval cell:

```js
const { connect, brief, REPORT_SCHEMA, parseReport } =
  await import(`${process.env.HOME}/.agents/skills/omo-harness/scripts/sdk.ts`)
const harness = connect()

const made = await harness.thread_create({
  harness: "codex",
  name: "csv-parser",
  cwd: "/abs/path/to/repo",
  json_schema: REPORT_SCHEMA,
  prompt: brief({
    goal: "Implement parseCsv in src/csv.ts so the tests in src/csv.test.ts pass.",
    context: "Bun 1.4, TypeScript strict. No runtime dependencies.",
    contract: "export function parseCsv(text: string): string[][]. Quoted fields may hold commas and doubled quotes.",
    files: { edit: ["src/csv.ts"], read: ["src/csv.test.ts"] },
    verify: ["bun test src/csv.test.ts"],
    done: ["Every test in src/csv.test.ts passes", "No new dependency"],
  }),
})
if (made.kind === "error") throw new Error(`${made.error.code}: ${made.error.next_action}`)

await tool.monitor({ description: "codex csv-parser turn", command: made.prompt.watch_command, filter: "^(turn_ended|idle)" })
```

When the monitor fires:

```js
const read = await harness.thread_read({ thread: "csv-parser" })
const report = parseReport(read.turn.structured_output) // undefined when the answer does not fit the schema
await harness.thread_send({ thread: "csv-parser", message: "bun test src/csv.test.ts fails: 'quoted newline' expected 2 rows, got 3. Fix parseCsv only." })
await harness.thread_close({ thread: "csv-parser" }) // once you have accepted the result
```

`brief()`, `REPORT_SCHEMA` and `parseReport` come from the SDK. How to write the brief: `references/prompting.md`. When children run side by side, pass `writes` (the PRs, branches or files a child changes) to `thread_create`: a second live thread naming one of them is refused `writes_held`.

## Being woken

Every create with a `prompt` and every send answers with a receipt. Arm its `watch_command` for every turn, here or on a device:

```js
await tool.monitor({ description: "<harness> <thread name> turn", command: receipt.watch_command, filter: "^(turn_ended|idle)" })
```

The command prints one line per event of that turn and exits at `idle`. It starts from the receipt's turn, so it also works when armed after the turn has already ended.

- Several threads: one monitor on `bun ~/.agents/skills/omo-harness/scripts/cli.ts watch --all` covers every thread of this machine and every device thread it created. Each line starts with the thread's name.
- Nothing else to do: `thread_read({ thread, wait_ms })` waits up to `wait_ms` (at most 600000) for the turns to end, then reads.
- A local receipt also has `result_path`, the turn's `result.json`. A path monitor fires only for a file that appears after it is armed, so arm it and call `thread_read` at once: if that read already shows the turn ended, the monitor will never fire. A device receipt has no `result_path`; use its `watch_command`.
- An `omo` thread created through your thread tools has no `watch_command`; its receipt carries `monitor: { type: "rpc", target }` for `tool.monitor`.

Line formats and the event stream: `references/monitors.md`.

## Verify it yourself

Before you call the work done:

- Scope: `git diff --stat` against the files the brief allowed. A change outside them is a defect.
- Contract: read the diff against the contract you wrote: names, signatures, dependencies.
- Checks: run the brief's verify commands yourself. The exit codes in the report are a claim. A thread created with `checks` has the runner run them after every turn: the receipts in `turn.checks` are observations (reused while their inputs are unchanged), while the child's report stays a claim.
- Screen: for anything visible, render it and look, at 390 and 1440 px at least.
- `deviations` and `unverified` in the report: each entry is a question you close.
- `turn.status` other than `success`, a `structured_error`, or `parseReport` returning `undefined` means the turn did not deliver what was asked. Read `turn.error` and the transcript items.
- `turn.failures.since_last_edit` above 0: a tool call failed after the child's last file edit and nothing fixed it. Find it in the transcript before trusting the report (`failures` in `references/sdk.md`).

When a check fails, send the evidence with `thread_send`: the command and its output, the screenshot path, the contract line it broke. A correction that replaces a message still queued behind the running turn withdraws that message first, `thread_retract({ thread, turn_id })` with the `turn_id` its send answered, so the wrong one never runs; `too_late` means its turn already started. After two corrections that do not land, take the task back.

## Lanes: the rules come with the call

When agents work as lanes (a lead, workers, a verifier), the tool carries the lane rules so nobody pastes them:

```js
await harness.lane_send({ to: "<thread>", task: "9", attempt: 1, message: "..." }) // address line + [rule-id@version] lines + text
const verdict = await harness.lane_accept({ report, input_hash: "<head now>" })    // { verdict: "accepted" } or why not
await harness.lane_report({ since_days: 7 })                                          // how many sends carried the rules
```

- `lane_send` puts `to=<to> task=<task> attempt=<n> from=<seat> reply=<address>` first, then one `[id@version] text` line per standing rule, then your text, and records the send in a ledger. `from` and `reply` default to the thread or session calling. `dry_run: true` returns the body and sends nothing.
- A worker reports `status: "delivered" | "partial" | "blocked"` (`REPORT_SCHEMA`), never done. Only `lane_accept` says done: it refuses `not_delivered`, `check_failed`, `nothing_ran` (exit 0 with `ran: 0`), `input_changed` (the check's `input_hash` is not the head now) and `check_expired` (past `valid_until`). A report from an older skill has status `unknown` and is never accepted.
- Before deleting a run folder, `lane_keep({ paths, dest })` copies the evidence out with its sha256, and `lane_clean({ dir, receipt })` refuses `no_receipt` while any file there is not kept. `writes_handoff({ resource, to })` moves a held resource to the next writer. `harness.device(name).lane_env_check({ names })` refuses `env_mismatch` (names only) when that machine holds other values; `harness.device(name).lane_versions({ spec_ref })` reports `version_skew`. Names: `references/names.md`.
- `brief()` with a `task` appends the same rule lines, so a report can cite them by id. `references/sdk.md` section 12 has the fields.

## Other machines

The interface starts from a machine. `harness.device(name)` is that machine's client and `harness.here` is this one's; the top-level calls are `here`'s, except that the top-level `thread_list` also lists the device threads this machine created.

```js
const box = harness.device("build-box")
await box.harnesses({ account: true }) // what build-box has: surfaces, binary, version, sign-in
await box.install()                   // clone or update this skill there and link it
const far = await box.thread_create({ harness: "agy", cwd: "/abs/path/on/build-box", prompt: "..." })
await tool.monitor({ description: "agy on build-box turn", command: far.prompt.watch_command, filter: "^(turn_ended|idle)" })
await harness.thread_read({ thread: `build-box/${far.thread.thread}` })
```

- `harness.devices()` lists the machines: the herdr-core roster (or only this one under ssh) merged with the account relay's devices.
- A process harness on another machine needs this skill and bun installed there, and the machine reached over herdr-core (`hc`) or ssh. `cwd` is a path on that machine.
- `omo` needs nothing installed on the device: the thread stays here and every step goes through the account relay. `harnesses()` on any device lists it, `available` when the relay shows that device online.
- From then on `<device>/<thread>` names the thread from anywhere. A device that does not answer gives `device_unavailable`, and the thread is kept.
- `thread_create` takes no `device` parameter. Choose the machine first.
- A machine without herdr-core is reached over ssh (`OMO_HARNESS_TRANSPORT=ssh`, or `ssh` and no `hc` on `PATH`) or through a command configured for it in `~/.config/omo-harness/links.json`: every call then rides one pipe to `cli.ts link serve` there, and a skill too old for that is served one command per call. Routes, failure reasons and the host id: `references/link.md`.
- From a shell, `bun ~/.agents/skills/omo-harness/scripts/cli.ts thread send --thread <t> --message - --wait` reads the message from stdin, prints the reply, and exits 0 when the turn succeeded, 1 when it failed, was canceled, interrupted or lost, when the call was refused or its steer failed, or when a turn sent after it hides its outcome (read the thread then), and 2 when `--wait-ms` ran out first. A usage error exits 64; `cli.ts thread <verb> --help` lists a verb's flags.
- `cli.ts thread <verb>`, `install`, `harnesses` and `models` take `--device <name>`, and every tool of `cli.ts mcp` but `devices` and `fleet` a `device` argument: the call then runs on that machine, as it does through `harness.device(name)`.
- `cli.ts acp --harness <id> [--device <name>]` is an ACP agent on stdio: an editor such as Zed started with that command drives threads of that harness, one session per thread (`references/sdk.md` section 11).

## Seeing the whole fleet

Every thread records who created it, once: the harness thread, omo session, terminal or process that made the call. A child is told its own thread (`OMO_HARNESS_THREAD`), so the threads it creates hang under it, on any machine.

```js
const fleet = await harness.fleet()          // every reachable machine: harness, model, machine, timing, who started it
for await (const change of harness.fleet_events({ signal })) { /* snapshot, then upsert / remove / machine */ }
```

`bun scripts/cli.ts fleet` prints the tree, `fleet --watch` keeps it current, and `cli.ts serve` answers the same rows read-only over HTTP on 127.0.0.1. A machine that does not answer is listed `unreachable`, never dropped. A row's `watched` counts the live watchers of that thread; a running thread with `watched: 0` is one nobody follows.

## Credentials

A runner starts when a turn is queued and none is working the thread, and it runs with the environment of the call that started it; it lives until the queue is empty. To hand one credential to a child, pass it at connect time, `connect({ env: { ...process.env, SOME_KEY: value } })`, and read the value from your vault inside the cell, never as a literal. The environment is not written to the thread's files. A child on another machine gets what `env` adds to your own environment as it was at connect (a value your process sets later changes nothing) on top of that machine's, and a name you set to `""` is set to the empty value there (and here); only names that describe this machine or session are not handed over (`PATH`, `HOME`, `PWD`, `OLDPWD`, `SHLVL`, `_`, `TMPDIR`, `USER`, `LOGNAME`, `SHELL`, `HC_TERMINAL_ID`, `HC_SOCKET`, this SDK's `OMO_HARNESS_*` settings and the omo session's `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_SESSION_CWD`, `OMO_PACKAGE_DIR`, `SENPI_PACKAGE_DIR`, `OMO_SDK_ROOT`, `OMO_CODING_AGENT_DIR`). Any other `OMO_*`, `PI_*` or `SENPI_*` name you set is refused with `env_reserved` (an omo child loses those namespaces), never withheld. The values travel in the call's stdin and reach the runner over a pipe, never a command line, a file or the environment of a helper on the way; a call whose runner never took them is refused and leaves no thread or turn behind. A call that cannot hand them over is refused with `unsupported` before anything is created or queued, naming them in `details.names`: `env_unsupported` (the device's skill predates handing them over, so nothing ran there; `device(name).install()` updates it), `env_relay` (an `omo` thread created or sent to through your thread tools, or an `omo` relay thread, whose session the omo CLI opens on the device; neither takes an environment from here), `env_scrubbed` (the harness's driver scrubs them from its child, or a certificate path it names is unusable), `env_not_applied` (a runner already working the thread started without them) and `env_changed_while_running` (it started with other values for them; send again once the thread is idle). A runner keeps only salted hashes of the values it was handed, never the values, and a turn that still reaches a runner with other values ends in an `error` result reading `env_changed_while_running`, and one whose child would start without them (a certificate path gone by then) reading `env_scrubbed`, without running; a steer that becomes a turn keeps its own sender's values. Never put a secret in a message: messages are stored in `request.json`, and the `omo` relay carries the message on a command line.

What is hidden, and what is not. A value handed through `env` is hidden as a whole: wherever a child's output, an event, a result or an error holds the whole value (raw, JSON-escaped or ASCII-escaped), it is replaced with `<handed value>` before it is kept or answered, and a stored string that would still hold it is refused. A value shorter than 8 characters is refused at connect (`env_value_too_short`), and so are a value made only of whitespace and JSON structure (`env_value_structural`) and one that could spell itself through the marker (`env_in_marker`). To hand a constructed header or structured credential without exposing its secret piece, pass it in `connect({ secrets: { HEADER: value } })`: `secrets` cannot repeat a name already in `env` (`env_secret_duplicate`), requires each masked part (including after a leading auth scheme such as `Bearer `) to be at least 8 characters (`secret_too_short_to_mask`), hides each piece across raw, JSON-escaped, and ASCII-escaped forms, and refuses with `env_unsupported` on devices whose skill predates `secrets`.

To drive `omo` threads through your own thread tools instead of the omo CLI, connect with `connect({ tools: tool })`.

## Read next

| When | Read |
|---|---|
| Every call, parameter, result field, error code, file on disk, variable, limit | `references/sdk.md` |
| How one harness is driven, its capabilities and measured traps | `references/harnesses.md` |
| Watch commands, event lines, `watch --all`, device streams | `references/monitors.md` |
| The fleet view: origins, rows, the stream, the CLI tree, the HTTP API | `references/fleet.md` |
| Writing a brief, correcting a result, per-harness notes | `references/prompting.md` |
| What FAP is, attaching an agent by spec file or terminal | `references/fap.md` |
| Writing a TypeScript driver for a new harness | `references/attach-a-harness.md` |
