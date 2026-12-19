# ACP full coverage: the generic wire, the new calls and the agent face

ACP coverage goes from 173 planned rows to none in twelve pull requests to the harness and three to the FAP spec. The event vocabulary lands first, then one generic ACP wire, eight new calls and an ACP agent face, all on the driver kit the harness already has. When it is done, any agent that speaks the Agent Client Protocol attaches to the host with one spec file, a caller can do through FAP calls everything an ACP client can do, and an editor such as Zed can drive any FAP thread because the host also speaks ACP as an agent.

This document is the plan for that work. It changes no code, and implementation starts on the lead's go.

Read at these commits: omo-harness-skill `a9cdf58`, fap `dda0204`, agent-client-protocol `927e3186` (the commit the coverage table pins, still the upstream head on 2026-12-01), claude-agent-acp 0.113.0 `bc752f8`, codex-acp `9b98550`, zed `48293a7`.

Contents:

1. What is true at the end
2. What exists today
3. What real ACP peers do
4. Decisions this plan takes
5. Design
6. The coverage table and its generator
7. Tests and proofs
8. Pull requests, in order
9. FAP spec changes
10. Risks
11. Not in this plan
12. Appendix A: every stable row
13. Appendix B: every unstable row

## 1. What is true at the end

The first line of `references/coverage-acp.md` reads:

```
ACP coverage: stable 198 rows, call 33, event 43, host 20, capability 54, face 48, planned 0, blank 0
```

Today it reads `call 12, event 7, host 6, planned 173`. Each of the 198 rows then names a passing conformance clause, and the generator refuses a stable row that is still planned or has no clause.

Five things work that do not work today.

- An ACP agent attaches by a spec file with `"wire": "acp"` and no TypeScript. The host negotiates ACP v1 or v2 with it, opens and resumes sessions, sends prompts with text, images, audio and embedded resources, and folds every `session/update` variant into one FAP event.
- The host answers what the agent asks of its client. It reads and writes files inside the thread's folders, runs the agent's terminals, and raises permission requests and elicitations as events that a caller answers with a call, or that the thread's preset answers.
- New calls fill the rows that had none: config options and modes, the agent's own session list, session deletion, login and logout, and cancelling one tool call or one terminal.
- `cli.ts acp --harness <id>` is an ACP agent on stdio. An editor configured with that command drives a FAP thread of any harness, on this machine or another.
- A round trip is tested: an ACP agent attached through the wire, served out again through the face, gives an ACP client the same frames the agent sent.

The work is three slices, the ones the table already names. A3 is the generic wire, 112 stable rows. A4 is the new calls, 13 rows. A8 is the agent face, 48 rows. The 25 rows that already have a verdict are re-proved on the generic wire, because today's note under the table says they describe a feature and not wire compatibility.

## 2. What exists today

| Piece | State | Where |
|---|---|---|
| ACP wire | One driver for one agent. It sends `protocolVersion: 1` with empty client capabilities, text prompts only, folds four update variants and declines every permission request | `scripts/src/drivers/agy-acp.ts`, `scripts/src/driver-kit/acp-frames.ts` |
| Coverage table | Generated from the pinned schema, 291 rows (198 stable, 93 unstable). A `host` verdict is checked by a string search for the method name in one of two files | `scripts/coverage/acp*.ts`, `references/coverage-acp.md` |
| Driver kit | `kit.rpcDriver` runs one process per runner. Its `answer` hook is synchronous and stateless, so a driver cannot read a file, hold a terminal or wait for a person | `scripts/src/driver-kit/specs.ts`, `rpc.ts`, `rpc-answers.ts` |
| Approvals | One table decides by preset and kind, at once, and says the decision as a notice | `scripts/src/driver-kit/approvals.ts` |
| Events | Eight stored kinds: `turn_started`, `assistant`, `thinking`, `tool`, `usage`, `notice`, `steered`, `turn_ended`. A tool call is two flattened lines | `scripts/src/core/events/events.ts` |
| Event vocabulary | A 1,001-line spec modeled on ACP v2, never merged. It maps every `session/update` variant to one FAP kind | draft PR sisyphuslabs/omo-harness-skill#39, issue sisyphuslabs/omo-harness-skill#38 |
| Messages | A string. `thread_send` and `thread_create` take no content blocks | `scripts/src/ops/fields.ts` |
| Op registry and faces | One definition per call, with an access level. The SDK, the command line and the MCP server are built from it | `scripts/src/ops/`, `scripts/src/faces/` |
| Probe cache | One precedent: the Codex app-server surface asks a binary once and keeps the answer by the binary's identity | `scripts/src/drivers/codex-app/probe.ts` |
| FAP spec | Says the generic ACP wire, the calls for empty rows and the agent face are planned, and quotes the 198, 12, 7, 6, 173 counts | `fap/docs/protocol/roadmap.mdx`, `fap/docs/get-started/related-protocols.mdx`, `fap/README.md` |

Two facts decide the order of the work. The event vocabulary is a hard prerequisite of the wire, because 36 stable `session/update` rows need a FAP kind to map to and the stream has none for them. And `scripts/tests/docs.test.ts` fails on any `thread_*` name in `SKILL.md` or `references/` that no call answers, so each reference page changes in the same pull request as its call. That is also why this plan lives in `docs/plans/`, which no test scans.

## 3. What real ACP peers do

"Generic" has to mean what shipping agents and editors do, so the peers were read at source and from recordings.

| Peer | What was read | What the wire must handle |
|---|---|---|
| agy 1.5.18, `agy acp` | The built-in driver and its tests | v1 only. Models through `session/set_model`, a method the pinned schema does not define. Presets are its own session modes. A backend failure arrives as a message chunk, then `end_turn` |
| Claude Code through claude-agent-acp 0.113.0 | `src/v1/acp-agent.ts`, `src/v2/`, `src/auth-methods.ts` | Serves v1 and v2 and picks by the requested version. Advertises `loadSession`, list, resume, close, delete, system prompt, additional directories, and the unstable fork, options, status, title, providers and MCP over ACP. Offers its terminal login methods only to a client that declares terminal auth. Calls `fs/read_text_file`, `fs/write_text_file`, `session/request_permission` and elicitation. Steering is a `_session/steering` extension on v1, advertised in `_meta` |
| Codex through codex-acp | README, `docs/steering.md`, `src/CodexAcpServer.ts` | Serves v1 and v2. On v2 a `session/prompt` sent during a turn steers it. Session options carry model, effort, approval and sandbox |
| Two more CLIs with a native ACP mode | The recordings made for PR sisyphuslabs/omo-harness-skill#39, `scripts/tests/fixtures/wire/*-acp-turn.ndjson` on its branch | v1. One answers `models` beside `modes` in `session/new`. Both put `usage` in the prompt reply, which the stable schema does not define. One lists four auth methods |
| Zed, as the client | `crates/agent_servers/src/acp/v1.rs`, `v2.rs`, `acp.rs` | Tries v2 only behind a feature flag and falls back to v1. On v1 it declares `fs` read and write, `terminal`, terminal auth, elicitation, the session markers for config options, compaction and notices, and `_meta` keys `terminal_output` and `terminal-auth`. On v2 it declares elicitation and terminal auth. It calls new, load, resume, list, close, delete, prompt, cancel, `set_mode`, `set_config_option`, login and logout, and the two per-entity cancels |

The design keeps these rules.

1. Both versions are live. Every adapter and the editor serve v1 and v2 side by side, and 89 of the 198 rows are v2 rows. The wire and the face each speak both.
2. Capabilities decide everything. The Claude adapter changes what it offers by what the client declares, so the host declares exactly what it serves and never calls a method the agent did not advertise.
3. Agents send shapes outside the pinned schema: `models`, `usage` in the reply, `_meta` keys with meaning. The wire reads tolerantly and writes strictly.
4. No branch on an agent's name. What differs between agents is read from what they advertise, or written in their spec file.

A read-only probe of two Linux build boxes on 2026-12-01 found agy 1.5.18 on both and no Claude Code, Codex or ACP adapter on the probed path. The live proofs of section 7 install the Claude adapter there first.

## 4. Decisions this plan takes

Each has a default the implementation follows unless the lead or the owner rules otherwise.

| # | Decision | Default | Why |
|---|---|---|---|
| D1 | Which ACP version a thread speaks | Each version is a surface of the driver, `acp-v1` and `acp-v2`. `acp-v1` is listed first while ACP calls v2 a Preview; a spec or a create can ask for v2 | ACP's own migration guide asks clients to keep v2 opt-in during Preview, and Zed gates it behind a flag. A thread already keeps its surface, so the version is pinned with no new mechanism. The order flips in one line when v2 is stable. The FAP roadmap's stated lean was v2 first |
| D2 | Who answers a request | The preset answers at once, as today, now recorded as a `request` and a `request_resolved` event. A thread created with `requests: { answer_ms }` waits that long for a caller's answer first. A thread created with `requests: "wait"` has no fallback | No existing caller gets slower. The 2026-11-27 decision that a request is always an event still holds |
| D3 | Version numbers | The agent wire stays `fap: 1`; `"wire": "acp"` is a third value of an existing field. The event stream gains `vocabulary: 2`, which a subscriber asks for | An older host already refuses an unknown wire by naming the field. An older caller that never asks keeps today's stream byte for byte |
| D4 | The event vocabulary | P2 lands the parts of PR sisyphuslabs/omo-harness-skill#39 that an ACP row needs and closes that PR as superseded. Hooks, the graph and fleet scope stay spec-only under issue sisyphuslabs/omo-harness-skill#38 | 36 stable rows wait on it, and the draft has been open since November 2026 |
| D5 | Files and terminals | The host answers them on the agent's machine. PR sisyphuslabs/omo-harness-skill#39 said "not adopted" | Every v1 agent that edits through its client needs them, and a caller on another machine cannot serve them |
| D6 | Presets on a generic agent | A spec file maps each preset it offers to the agent's own mode, option or launch flag. Without a map the agent offers `full-access` only | A permission request is advisory in ACP, so the host cannot promise `read-only` for an agent it knows nothing about |
| D7 | Unstable rows | 68 of 93 are taken because a shipping agent sends them or they cost nothing. 25 are deferred in five groups, each with a reason in Appendix B | The table counts stable rows; the unstable ones must not be left blank either |
| D8 | Built-in agents | `agy-acp` moves onto the generic wire and keeps its id. `claude-acp` is added. The two recorded CLIs and Codex ship as tested example spec files, not built-ins | A built-in claims capabilities, and a claim needs a live proof |
| D9 | Live model calls | Recordings replay in the suite. Each real agent gets one live run per milestone, and the implementing lane tells the lead the call count and the measured cost of the first call before any repeat | The team's rule on repeated paid model calls |

Three things need the lead before the go. The first is a ruling on D1 to D9, or silence, which takes the defaults. The second is the lane that still holds PR sisyphuslabs/omo-harness-skill#39: it is retired or handed P2 before P2 starts. The third is whether the security diff read applies to P6 and P10.

## 5. Design

### 5.1 Two ways to build the wire, and the one chosen

**Design 1: a spec for `kit.rpcDriver`, with one new hook.** The generic wire is an `RpcSpec`, like the FAP wire and the Codex app-server surface. The kit gains one optional member, `peer`, a per-child object that answers the harness's requests asynchronously and holds state for the child's life.

**Design 2: a standalone ACP client.** A new module implements `Conversation` itself: its own child handling, its own turn loop, its own recovery.

| | Design 1 | Design 2 |
|---|---|---|
| Coupling | Bound to the kit's turn loop, which is built on one prompt per turn | Free of it, which ACP v2 would like, since v2 has no turn |
| Testability | Conformance clauses C01 to C20 run on it unchanged, with the stand-ins and scripted children the suite has | Every clause needs the new loop proved again |
| Migration | `agy-acp` moves with its tests intact: same kit, same recovery | `agy-acp` is rewritten |
| Failure modes | One new seam, the peer | A second copy of ready, steer, abort, settle, recover and lost-turn handling, each a place to diverge |
| What it cannot do | See work the agent starts with no prompt, because a runner stops its child when no turn is queued | The same, for the same reason: no host process stays up |

**Chosen: Design 1.** The only thing Design 2 buys is turns the agent starts by itself, and neither design can see those until a host process outlives a runner, which issue #9 tracks. Design 1 reuses the recovery and steer code that took the longest to get right, and it keeps one driver kit. The wire declares `turns.unprompted: false` so no caller expects otherwise.

### 5.2 Contracts between the pieces

These six seams are fixed first, so that pieces built in parallel do not wait on each other.

**S1. Event kinds (P2).** `HarnessEvent` in `driver-kit/contract.ts` and `EventBody` in `core/events/events.ts` gain the kinds of section 5.5. A stored line of the new family carries `v: 2`. Every existing line is written exactly as today.

**S2. Controls (P3).** `core/requests/controls.ts` is a queue beside the steer inbox: a caller's process writes an item under the thread's folder and rings the bell, the live runner settles it once, and the call waits a bounded time for the settlement. Two kinds exist, `answer` and `cancel_entity`. A thread with no live runner refuses both.

**S3. Requests (P3).** `core/requests/requests.ts` raises a request and resolves it once:

```ts
raise({ request_kind, title, description?, subject?, options?, schema?, url?, fallback?, answer_ms })
  -> Promise<{ outcome: "answered" | "declined" | "cancelled" | "timed_out" | "auto"; answer?; by }>
```

It writes the `request` event, waits for a valid `answer` control, the deadline, or the end of the turn, writes `request_resolved`, and returns. The clock is injected, so no test sleeps.

**S4. The peer (P3).** `RpcSpec` gains:

```ts
readonly peer?: (io: PeerIo) => Peer;

type PeerIo = {
  thread: ThreadContext; ask: Ask; notify: Notify;
  tell: (event: HarnessEvent) => void;   // inside a turn, or held for the next
  raise: Requests["raise"];              // S3
  controls: AsyncIterable<Control>;      // S2
  ended: AbortSignal;                    // the child is gone
};
type Peer = {
  serve: (frame: Frame) => Promise<Frame> | undefined;  // a request from the harness
  close: () => Promise<void>;                           // reap what it started
};
```

`rpc.ts` makes one peer per child before the ready probe, routes every frame through `serve`, passes the peer to `opened`, and calls `close` on every exit path. The existing synchronous `answer` hook stays for the drivers that use it.

**S5. Content (P4).** `TurnInput` gains `content?: readonly ContentBlock[]`. `message` stays and holds the text of the blocks, so a harness that reads only `message` keeps working. `Capabilities` gains an optional `content` list.

**S6. Surface functions (P5, P9).** `Surface` gains an optional `probe` in P5, which answers what a surface learns from its agent without a turn. In P9 it gains `sessions`, `delete_session`, `login`, `logout` and `config`, each present exactly with its capability, as `account` and `fork` are today.

### 5.3 Where the code goes

```
scripts/src/wire/acp/
  jsonrpc.ts       frames, ids, errors, $/cancel_request
  negotiate.ts     initialize in the v1 and v2 shapes, version choice
  capabilities.ts  the ACP field -> FAP capability map the generator checks
  probe.ts         initialize without a session, kept per binary
  session.ts       new, resume, load, fork, close
  prompt.ts        content blocks out, stop reasons in
  updates.ts       session/update -> events, v1 and v2
  permission.ts    session/request_permission -> a request
  fs.ts            fs/read_text_file, fs/write_text_file
  terminal.ts      terminal/* and the processes behind them
  elicitation.ts   elicitation/create, elicitation/complete
  auth.ts          login, logout, status
  config.ts        modes, config options, models
  recover.ts       what became of a turn a dead runner claimed
  ext.ts           underscore methods, the steering extension
  spec.ts          the RpcSpec that ties them together
scripts/src/driver-kit/acp.ts          acpDriver(spec, kit), as fap.ts is for the FAP wire
scripts/src/faces/acp/             the agent face (section 5.8)
scripts/src/conformance/acp.ts     clauses A01 to A19
scripts/src/conformance/roundtrip.ts  clauses R01 to R08
scripts/tests/support/fake-acp.ts  the stand-in agent, v1 and v2
```

`driver-kit/acp-frames.ts` is deleted when `agy-acp` moves. No second copy of the frame code stays.

### 5.4 The generic wire

**The spec file.**

```json
{ "fap": 1, "id": "claude-acp", "label": "Claude Code over ACP", "wire": "acp",
  "command": ["claude-agent-acp"],
  "usage": "tokens",
  "acp": {
    "versions": [1, 2],
    "presets": {
      "full-access":  { "config": { "mode": "bypassPermissions" } },
      "accept-edits": { "config": { "mode": "acceptEdits" } },
      "auto":         { "config": { "mode": "default" } },
      "read-only":    { "config": { "mode": "plan" } }
    },
    "reasoning": ["low", "medium", "high", "xhigh"]
  } }
```

`acp.versions` lists what the surface list may hold, in order. `acp.presets` maps a preset to `config` values, a `mode`, or launch `args`; the presets offered are its keys. `acp.reasoning` lists the levels the agent's `thought_level` option takes. The mode ids above are placeholders until P8 reads them from the adapter's own answer. Every other field means what it means for the FAP wire.

**Initialize and capabilities.** The probe starts the agent, sends `initialize`, keeps the whole answer and stops the agent. No session is opened and no login starts, so the check stays passive. The answer is kept per binary identity and spec hash under `probes/`, and `harnesses({ refresh: true })` asks again. A command with no stable identity, such as an adapter started through `npx`, has its answer kept for a day. `harnesses()` then shows, for each surface, the capabilities mapped below and an `acp` block with the agent's name and version, the version negotiated, and the ids and names of its auth methods.

At a runner's start the wire sends `initialize` in the pinned version's shape. An answer naming another version ends the turn `error` with `error_kind: "acp_version_changed"`, because a thread keeps its surface. `error_kind` is a new optional field of a turn's result, added in P5. A probe that asked for v2 and was answered v1 records v1, and the v1 surface sends a v1 `initialize` of its own, since an agent that read a v2 request did not see the v1 capabilities.

What the host declares as a client is decided per thread:

| Client capability | Declared when |
|---|---|
| `fs.readTextFile` | Always, unless the spec sets `acp.fs: false` |
| `fs.writeTextFile` | The preset allows `file_change` in the approval table: `full-access`, `accept-edits` |
| `terminal` | The preset allows `command`: `full-access` |
| `elicitation.form`, `elicitation.url` | Always. An elicitation is a request event |
| `auth.terminal` | Always. `account_login` hands a terminal method's command to a person |
| `plan`, `session.compaction`, `session.configOptions` and its `boolean`, `session.notices`, `subagents` | Always. Each is an event kind |
| Unstable display markers: prompt suggestions, cursors, commands | Only when the client that created the thread asked, through `thread_create({ client })` |
| `_meta` at any level | Whatever the creating client handed in, unchanged |

A served capability is declared exactly when the approval table would allow the act, so there is no path where the agent asks and is silently refused. The appendices mark such a row `served` when the host does the work (files, terminals, elicitation, auth) and `display` when the host turns it into an event.

What the host reads from the agent becomes FAP capabilities:

| ACP field (v1 name) | FAP capability | Gates |
|---|---|---|
| `loadSession`, `sessionCapabilities.resume` | `resume` | Continuing a conversation in a new runner |
| `promptCapabilities.image`, `.audio`, `.embeddedContext` | `content` | Which blocks `thread_send` accepts |
| `mcpCapabilities.http`, `.sse` (v2 adds `stdio`) | `mcp` | Which `mcp_servers` a create accepts |
| `sessionCapabilities.list`, `.delete` | `sessions` | `sessions`, `session_delete` |
| `sessionCapabilities.close` | `close` | Sending `session/close` |
| `sessionCapabilities.additionalDirectories` | `add_dirs` | `add_dirs` on a create |
| `sessionCapabilities.systemPrompt` and its modes | `system_prompt` | `system_prompt` on a create |
| `auth`, `auth.logout` | `account` | `account_login`, `account_logout` |
| Unstable `fork`, `options`, `status`, `title`, `auth.status` | `fork`, `models`, `recover`, `rename`, `account.status` | The matching call |

`wire/acp/capabilities.ts` exports this map as data, and Appendix A gives each field its exact target, such as `content.image`. The coverage generator imports the map, so a capability row can only claim a target the wire really reads.

**Sessions.** With no session the wire sends `session/new` with `cwd`, the MCP servers, and the additional directories and system prompt when advertised. With a session it sends `session/resume` when advertised, else `session/load` when `loadSession` is set, and on v2 always `session/resume`. Updates replayed by `session/load` arrive before its reply and are not this turn's events, so they are dropped until the reply. An agent with neither starts fresh in each runner and its surface says `resume: false`. On close the wire sends `session/close` when advertised, on v2 always, then closes stdin.

**Prompts.** `session/prompt` carries the content blocks. Text and resource links are baseline; an image, audio or embedded resource the agent did not advertise is refused at `thread_send` with `unsupported` before anything is sent. On v1 the reply ends the turn. `end_turn` is `success`, `cancelled` is `interrupted`, and `refusal`, `max_tokens` and `max_turn_requests` end the turn `error` with the stop reason kept in `harness_status`. A `usage` object in the reply is read when present.

**Updates.** Each variant folds to the event kind of Appendix A. An unknown variant is kept whole as an `other` event. The fold is driven by the schema: a test builds one instance of every variant from the pinned schema, so a refreshed schema with a new variant fails until it is mapped.

**Plans and tool calls.** A v1 `tool_call` and every `tool_call_update` are upserts of one `tool_call` entity, with its status, kind, title, locations, raw input and output, and content that is text, a diff, a terminal or a reference to another session. A call that ends `failed` still counts in the turn's `failures`, and the two legacy `tool` lines are still written. A v1 `plan` is the whole plan with no id and becomes a `plan` event with one fixed id per thread. `plan_update` and `plan_removed` name their plan.

**Permission.** `session/request_permission` becomes a request of kind `permission`. Its approval kind comes from the tool call: `edit`, `delete` and `move` are `file_change`, `execute` is `command`, anything else is `permission`, and on v2 a `command` subject is `command`. The fallback is the table's decision for the thread's preset. An allow picks the first `allow_once` option and never `allow_always`, so a preset grants nothing durable. A decline picks `reject_once`, then any reject option, then the `cancelled` outcome. A caller's answer names an `option_id`, and an allow answer is refused with `scope_denied` unless the caller's own preset ceiling would allow that kind. When the turn is interrupted every pending request is answered `cancelled`, as ACP requires of a client.

**Files.** `fs/read_text_file` and `fs/write_text_file` act inside the thread's root set, which is its `cwd` and `add_dirs`. A path is resolved through symlinks first and compared by path segments. A path outside, a symlink that leaves, and a target that is not a regular file are refused with an error and a `notice`. A missing file answers `-32002`. A write to a file that controls execution or approval, such as anything under `.git/` or an agent's settings and MCP configuration, counts as kind `permission` and so needs `full-access`. File content is never written to an event.

**Terminals.** `terminal/create` starts the command without a shell, in a folder inside the root set, as a process in the runner's group. Output is kept up to `outputByteLimit`, cut from the start at a character boundary. A `terminal` event reports the command and later the exit status, and `terminal_chunk` events carry the output. A terminal ends on `terminal/kill`, on `terminal/release`, when its session closes, and when the runner dies.

**Elicitation.** `elicitation/create` becomes a request of kind `elicitation` with a `schema` in form mode or a `url` in URL mode. `elicitation/complete` resolves the URL request. The fallback is `decline` under every preset, since only a person can answer a question.

**Auth.** An answer of `-32000` ends the turn `error` with `error_kind: "auth_required"` and a `next_action` naming `account_login`. That call starts a short-lived agent, and for a method of type `agent` sends `authenticate` on v1 or `auth/login` on v2. For a method of type `terminal` it answers the exact argv and environment for a person to run on that machine, and runs nothing. The values are shown as given, with names that change program lookup or loading flagged.

**MCP servers.** `thread_create({ mcp_servers })` takes stdio, HTTP and SSE entries and refuses a transport the agent did not advertise. The entries are sent again on every resume, so they are stored with the thread. Their `env` and `headers` are kept the way values handed in `connect({ env })` are kept, and masked in every event and result.

**Cancel.** `thread_interrupt` sends the `session/cancel` notification. A request of the host's own that an interrupt or close overtakes, such as a long `session/load`, is withdrawn with `$/cancel_request`. When the agent cancels a request it made of the host, a terminal wait or a permission, the host answers `-32800`.

**Modes, options, models.** The agent's `configOptions` are kept as the thread's config snapshot and reported as `config` events. The thread's model goes to the option of category `model`, its reasoning level to `thought_level`, and its preset to whatever the spec maps. An agent with `modes` and no mode option gets `session/set_mode`. An agent that answers the older `models` object gets `session/set_model`. A model the agent does not list ends the turn with the list in the error. The model `default` sets nothing.

**ACP v2 (P7).** The `acp-v2` surface differs in these ways. It has no client file or terminal methods, no `session/load` and no `session/set_mode`, so those parts of the wire are not used. `initialize` sends `info` and `capabilities`. The prompt reply only accepts the prompt and names the user message; the turn ends at the `state_update` that reports `idle`, whose stop reason is the outcome. The prompt carries the turn's idempotency key, so a prompt resent after a lost reply is answered once. Messages, tool calls, terminals and plans are upserts and chunks, which is the event model already. And a message sent while a turn runs is a second `session/prompt`, which the surface offers as `steer`.

**Extensions.** A request from the agent whose method starts with `_` is answered `-32601` unless an extension claims it, and such a notification is ignored. One extension ships: when the agent's `initialize` answer advertises `_meta.steering.supported`, a steer on v1 is sent as `_session/steering` with `idleBehavior: "promptRequired"`, so an idle agent hands the message back and the core queues it.

### 5.5 Events

P2 adds the kinds below to the log and to the stream. Each is the kind PR sisyphuslabs/omo-harness-skill#39 section 3 defines, with snake_case names for ACP's camelCase fields and `_meta` kept unchanged.

| Kind | Entity id | From |
|---|---|---|
| `message`, `message_chunk` | `message_id`, with `role` user, assistant or thought | Message updates and chunks |
| `peer_message`, `peer_message_chunk` | `message_id` | `session_message` and its chunk |
| `tool_call`, `tool_call_chunk` | `tool_call_id` | `tool_call`, `tool_call_update`, `tool_call_content_chunk` |
| `terminal`, `terminal_chunk` | `terminal_id` | Host terminals on v1, `terminal_update` and its chunk on v2 |
| `plan`, `plan_removed` | `plan_id` | `plan`, `plan_update`, `plan_removed` |
| `state` | none | `state_update`; on v1 derived from the prompt and its reply |
| `info`, `usage`, `notice`, `config`, `commands` | none | The five matching updates, and `current_mode_update` |
| `compaction`, `compaction_chunk` | `compaction_id` | The two compaction updates |
| `subagent` | `thread` | `subagent_update` |
| `request`, `request_resolved` | `request_id` | Permission requests and elicitations |
| `replay_complete` | none | The end of a replay |
| `other` | none | Any variant the host does not know, kept whole |

Three rules keep every existing consumer working.

1. Every line written today is still written, in the same order and shape. The new family is extra lines.
2. `events()`, `watch` and the link's `subscribe` yield today's stream unless the subscriber passes `vocabulary: 2`. The existing goldens and `tests/mixed-version.test.ts` must pass unchanged, and that is the check.
3. Every driver gets the new family, because the one writer, `narrate`, also turns `text`, `thinking`, `tool_start`, `tool_end`, `usage` and `notice` into their new kinds. A Claude SDK thread and a Codex thread therefore have a vocabulary 2 stream without a change to their drivers, and the face can serve them.

Writing both families grows the log, by an estimated factor of two for answer text. The alternative, storing only the new family and deriving the old at read time, touches every reader of the log (watch, transcript, failures, recovery) in one change. It is the better end state and the worse first step. P2 measures bytes per turn on the recorded fixtures before and after and puts the numbers in the pull request.

### 5.6 Requests

A request is raised by the peer (S3), reaches every vocabulary 2 subscriber as a `request` event, and appears in `thread_read` under `requests` while it is pending. The call `request_answer({ thread, request_id, option_id?, answer?, comment? })` writes an `answer` control (S2). The first valid answer resolves the request, a later one is refused with `already_answered`, and an answer with no live runner is refused with `approval_unavailable`. The access level of the call is `operate`.

How long a request waits is the thread's `requests` setting from decision D2. With `"preset"`, the default, the fallback answers at once and the event pair still records it, with `outcome: "auto"` and `by.actor: "preset"`. With `{ answer_ms }` the request waits that long first. With `"wait"` there is no fallback and the request stays pending until it is answered or the turn is interrupted.

The dedicated drivers (Claude SDK, Codex app-server, omp, omo) keep answering through their own hook in this plan.

### 5.7 The new calls

| Call | Does | ACP |
|---|---|---|
| `request_answer` | Answers a pending request | The reply to `session/request_permission` and `elicitation/create` |
| `thread_config_get`, `thread_config_set` | Reads and sets one option by id. Model, reasoning and preset are three categories; `thread_set_model` and `thread_set_reasoning` stay as they are | `session/set_config_option`, `session/set_mode` |
| `sessions` | Lists the agent's own sessions for a harness, by `cwd`, with a cursor | `session/list` |
| `session_delete` | Deletes one of them | `session/delete` |
| `account_login`, `account_logout` | Signs a harness in or out on a machine | `authenticate`, `auth/login`, `logout`, `auth/logout` |
| `entity_cancel` | Stops one tool call or one terminal of a running turn | `tool_call/cancel`, `terminal/cancel` |

`thread_create` gains seven fields across the pull requests: `requests` in P3, `content` in P4, `mcp_servers` and `system_prompt` in P6, and `config`, `client` and `session` in P9. `client` carries the calling client's name, version, display capabilities and capability metadata. `session` adopts one of the agent's own sessions as a new thread and replays its history into the log, ending with `replay_complete`. `thread_send` gains `content`. A block is at most 5 MB decoded and a message 20 MB in all; over that the call answers `message_too_large` and says to put the file on the machine and send a resource link.

Each call is one definition in `scripts/src/ops/` with its access level (`read` for `thread_config_get` and `sessions`, `operate` for the rest), so the SDK, the command line and the MCP server get it at once. A surface without the function refuses with `unsupported`. Only the generic wire implements them in this plan.

A thread's config is stored and applied from the next turn, as a model change is today. `thread_config_set` checks the value against the snapshot, stores it and answers the new snapshot. If the agent then refuses, the turn says so in a `notice` and a `config` event carries the real state.

### 5.8 The agent face

`bun cli.ts acp --harness <id> [--surface <id>] [--device <name>] [--preset <preset>]` is an ACP agent on stdin and stdout. It imports only the SDK, as every face does. A session id is a thread id.

| The editor sends | The face calls | Note |
|---|---|---|
| `initialize` | `harnesses()` | Serves v1 and v2 and picks the highest at or below the request, or answers `-32022` with `requested` and `supported`. Capabilities come from the harness's row. For a harness on the ACP wire the agent's own capability objects and their `_meta` are given back at the same paths |
| `session/new` | `thread_create` with `requests: "wait"` and the editor's `client` block | Answers the config snapshot, and on v1 the presets as `modes` |
| `session/load`, `session/resume` | `thread_read`, `events({ vocabulary: 2, replay })` | A load replays the thread's own log as updates. On v2 a replay ends with `replay_complete` |
| `session/list` | `thread_list` | The harness's threads, by `cwd`, paged |
| `session/prompt` | `thread_send({ content })`, then `events` from the receipt's `seq` | On v1 the reply waits for `turn_ended` and carries the stop reason. On v2 it names the user message and `state_update` follows |
| `session/cancel` | `thread_interrupt` | |
| `session/close` | `thread_interrupt`, then the face lets the thread go | The thread stays idle and resumable, which is what an ACP close means. It is not archived |
| `session/delete` | `thread_close`, and `session_delete` where offered | |
| `session/set_mode`, `session/set_config_option` | `thread_config_set` | |
| `authenticate`, `auth/login`, `logout`, `auth/logout` | `account_login`, `account_logout` | |
| `tool_call/cancel`, `terminal/cancel` | `entity_cancel` | |

In the other direction every vocabulary 2 event becomes its `session/update`, a `request` becomes `session/request_permission` or `elicitation/create` to the editor, and the editor's reply becomes `request_answer`.

The face never asks the editor for a file or a terminal. The agent runs on the host's machine, which may not be the editor's, so the host serves those there (decision D5).

When the editor disconnects, the face interrupts the turns it started and exits. The threads stay idle and can be resumed. `--keep-running` leaves the turns to finish.

**The round trip.** `scripts/roundtrip.ts` wires a client stand-in, the face, the host and an agent stand-in in a row:

```
ACP client stand-in <-> cli.ts acp (the face) -> SDK -> host -> runner -> wire acp <-> ACP agent stand-in
```

The agent stand-in plays a transcript. The client stand-in plays the other side. The kit then compares what the client received with what the agent sent, and what the agent received with what the client sent, after replacing session ids, JSON-RPC ids and timestamps. The transcripts are one synthetic file per version, built from the pinned schema with every variant, every content block, every capability path and a `_meta` at each level, plus the recordings of real agents. Files and terminals end at the host by design, so they are outside the comparison.

## 6. The coverage table and its generator

P1 changes `scripts/coverage/acp.ts` and `acp-verdicts.ts`.

- Two verdict kinds are added. `capability <name>` is valid only when `wire/acp/capabilities.ts` maps that ACP field to that name. `face <clause>` is valid only when the round-trip kit exports that clause.
- A proof map, `scripts/coverage/acp-proofs.ts`, names one or more conformance clauses per row.
- `planned` keeps `A3`, `A4` and `A8` for any row and gains `U1` to `U5` for unstable rows only, with a legend line each.
- The first line gains the two kinds.
- An `event` target is checked against the vocabulary 2 kinds. The seven rows that say `text`, `thinking`, `tool_start` and `tool_end` today are renamed to `message_chunk` and `tool_call` when the generic wire folds them.

P11 turns on `--strict`, which the test then always passes. A stable row may not be planned. Every stable row has a clause that the conformance or round-trip kit exports. A `host` row's file answers the method, as today. `HOSTS` becomes the files under `wire/acp/`, and the six rows that name `drivers/agy-acp.ts` and `driver-kit/acp-frames.ts` are re-pointed in P5, P6 and P8.

`references/coverage-t3code.md` moves as a side effect. Its rows `requests`, `permission-mode`, `configuration`, `attachments`, `entities`, `cancel-entity` and `sessions` wait on calls this plan builds, and each flips with its proof test in the pull request that adds the call.

## 7. Tests and proofs

### 7.1 The stand-in agent

`scripts/tests/support/fake-acp.ts` is a complete ACP agent for both versions that follows the conformance kit's protocol (`HARNESS_KIT_RECORD`, `HARNESS_KIT_MODE`, `HARNESS_KIT_HOLD`). Its modes make it ask each kind of permission, read and write a file, run a terminal, raise each elicitation, send every update variant, answer `-32000`, replay on load, ignore a cancel, and die mid-turn. The generic driver runs C01 to C20 against it on both surfaces.

### 7.2 Wire clauses

Each clause is a line of `conformance.ts --driver <spec> --binary fake-acp.ts --surface acp-v1|acp-v2`.

| Clause | Checks |
|---|---|
| A01-NEGOTIATE | The version asked and the version pinned; v2 asked and v1 answered; `-32022`; a changed version refuses the turn |
| A02-DECLARED | For every client capability row of the schema, the `initialize` request declares it exactly when section 5.4 says, under each preset |
| A03-GATED | For every agent capability row, the gated method or field is never sent with the capability off and is sent with it on, and the FAP call refuses `unsupported` when off |
| A04-SESSION | New, resume, load with its replay dropped, fork, close; nothing left running |
| A05-PROMPT | Each content block against its capability; each stop reason to its status |
| A06-UPDATES | Every update variant of the schema becomes its event; an unknown one is kept whole |
| A07-PERMISSION | Each approval kind under each preset: the option chosen, the event pair, an answer before the deadline, a refused allow over the ceiling, `cancelled` on interrupt |
| A08-FS | Read with `line` and `limit`; write creates; outside the root set, a symlink out and a non-regular file are refused; a missing file is `-32002`; a guarded path needs `full-access` |
| A09-TERMINAL | Create, output, wait, kill, release; truncation at a character boundary; no process after close and after the runner is killed |
| A10-ELICIT | Form, URL and complete; the fallback |
| A11-AUTH | Methods listed; `-32000` to `auth_required`; login by an agent method; a terminal method answers argv and runs nothing; logout; status |
| A12-MCP | Each transport against its capability; servers sent again on resume; their secrets masked |
| A13-CANCEL | `session/cancel` with pending permissions; `$/cancel_request` both ways |
| A14-CONFIG | Options and modes set and reported; the preset map; a model the agent lacks; the older `models` object |
| A15-STATE | On v2 the turn ends at `idle`; a prompt resent with its key runs once; recovery through `session/status` once the dead runner's agent has exited (while it lives, the cut turn is `lost`) |
| A16-ENTITY | Cancel of one tool call and one terminal, refused without `capabilities.cancel` |
| A17-SESSIONS | List with paging, adopt, delete |
| A18-META | `_meta` on updates, content and capabilities reaches the events and the row unchanged |
| A19-EXT | An unknown `_` request is `-32601`; the steering extension when advertised |

A02, A03 and A06 walk the pinned schema's rows, so a refreshed schema that adds a row fails them until the row is handled.

### 7.3 Round-trip clauses

| Clause | Checks |
|---|---|
| R01-CAPS | Every capability path of both sides, with its `_meta`, is equal at both ends, in both directions |
| R02-UPDATES | Every update variant, an unknown one included, reaches the client equal |
| R03-CONTENT | Every content block, an unknown one included, reaches the agent equal |
| R04-REQUESTS | A permission request and each elicitation, with the reply, both ways |
| R05-CONTROL | Cancel, config, mode, close and delete arrive as the calls of section 5.8 |
| R06-REPLAY | A load and a v2 resume with replay give the client the history the agent sent |
| R07-SDK-CLIENT | The client of the official ACP TypeScript SDK, pinned as a dev dependency, completes a session against the face on both versions |
| R08-EDITOR | Zed drives one thread through the face; evidence is a screenshot and the editor's ACP log |

R08 runs on a Linux box under a virtual display, never in a person's desktop session. If Zed cannot render there, R07 is the gate and R08 is recorded as not run, with the reason.

### 7.4 Real agents

Each real agent is proved once live and then replayed from its recording.

The live script is the same for each: `harnesses()` shows the agent with its probed capabilities; a thread under `accept-edits` is asked to read a file and edit it, the `request` pair appears and the edit is on disk; a second turn in the same thread runs a shell command; a message with an image is sent where the agent takes images; a turn is interrupted; the thread is closed and no process of it is left.

| Agent | Proof | In |
|---|---|---|
| agy, `agy acp` | Live, plus its existing tests unchanged | P8 |
| Claude Code through claude-agent-acp | Live on v1 in P8 and on v2 in P7, plus recordings `acp-claude-*.ndjson` | P8, P7 |
| The two recorded CLIs | Replay of the PR sisyphuslabs/omo-harness-skill#39 recordings through the generic wire | P5 |
| Codex through codex-acp | An example spec file; live only if its login is at hand | P8 |

Recordings are made with a tee wrapper as the spec's command and cleaned the way `scripts/tests/fixtures.test.ts` demands: fixed session ids, `/work` for paths, no person, machine or home folder. A key for a live run is read through the vault SDK at run time and handed with `connect({ env })`; it is never printed and never on a command line.

### 7.5 Where the suite runs

Hosted CI gave no signal on this repository when last checked, on 2026-11-30: its verify job ended without running a step. Each pull request runs `bun run verify` on a Linux build box, and the exit code, pass count and seconds are posted as a comment before the merge. The suite is split across the Linux build boxes by measured load. Nothing is run on the coordinating machine.

## 8. Pull requests, in order

| PR | Title | Size | Needs | Slice |
|---|---|---|---|---|
| P1 | coverage: capability and face verdicts, a proof per row | S | - | all |
| P2 | events: the entity vocabulary in the log and the stream | L | - | A3 |
| P3 | core: the peer hook, request events and `request_answer` | M | P2 | A3 |
| P4 | core: content blocks in `thread_create` and `thread_send` | M | - | A3 |
| P5 | wire acp: negotiation, sessions, prompts, updates and cancel on v1 | L | P1, P2, P3, P4 | A3 |
| P6 | wire acp: the host answers permissions, files, terminals and elicitations | L | P5 | A3 |
| P7 | wire acp: the v2 surface | L | P6 | A3 |
| P8 | agy-acp on the generic wire; `claude-acp`; live proofs | M | P6 | A3 |
| P9 | calls: config, sessions, account, entity cancel, adoption | L | P7 | A4 |
| P10 | face: `cli.ts acp` and the round-trip kit | L | P9 | A8 |
| P11 | coverage: no stable row is planned | S | P8, P10 | all |
| P12 | proof: an editor drives a thread | S | P10 | A8 |

P1, P2 and P4 touch different files and can be open together. P3 and P5's first half can overlap once P2's kinds are fixed. P8 does not wait for P7. The critical path is P2, P3, P5, P6, P7, P9, P10, P11.

P6 and P10 are security-class: one gives an agent the host's file and process access through a new door, the other puts an editor in front of every harness. Ask the lead whether the security diff read applies to them.

Four open pull requests touch the conformance kit, the device layer and runner tests (sisyphuslabs/omo-harness-skill#160 to sisyphuslabs/omo-harness-skill#163), and sisyphuslabs/omo-harness-skill#47 touches the omo driver. P3 and P5 rebase over whichever of them lands first.

Each pull request is main plus its own commits, squash merged, with its verify receipt. Each one also updates the reference pages for what it adds, regenerates `references/sdk.md` with `tools/render-reference.ts`, and moves its rows in `acp-verdicts.ts` and `acp-proofs.ts`.

The FAP repository follows in three pull requests, so the public spec never says built before the host is.

| PR | After | Changes |
|---|---|---|
| F1 | P8 | The ACP wire, requests, content blocks and the event vocabulary |
| F2 | P9 | The new calls and `schema/ops.json` |
| F3 | P11 | The agent face, final counts, the roadmap and README status, the commit pin |

## 9. FAP spec changes

| File | Change | PR |
|---|---|---|
| `docs/protocol/acp-wire.mdx` (new) | Attaching an ACP agent: the spec file, version choice, what the host declares and reads, presets, what the host answers | F1 |
| `docs/protocol/requests.mdx` (new) | `request` and `request_resolved`, `request_answer`, the fallback and deadline, who may allow | F1 |
| `docs/protocol/content.mdx` (new) | Content blocks in calls and events, size limits, capability gating | F1 |
| `docs/protocol/events.mdx` | The vocabulary 2 kinds, the `vocabulary` parameter, what stays; the Planned note at its end goes | F1 |
| `docs/protocol/tool-calls.mdx` | The tool call entity, terminals, permissions through requests | F1 |
| `docs/protocol/prompt-turn.mdx` | `content`, `state` events, stop reasons | F1 |
| `docs/protocol/initialization.mdx` | `"wire": "acp"` and the `acp` block in the spec file | F1 |
| `docs/protocol/thread-setup.mdx` | New `thread_create` fields, `sessions`, `session_delete`, the account calls, the probed capabilities in `harnesses()` | F2 |
| `docs/protocol/errors.mdx` | `already_answered`, `approval_unavailable`, the `auth_required` error kind | F1, F2 |
| `docs/protocol/schema.mdx`, `schema/ops.json` | Regenerated from the registry with the new calls | F2 |
| `schema/events.json` (new) | The event kinds as JSON Schema, generated from the host | F1 |
| `docs/protocol/acp-face.mdx` (new) | Serving threads as an ACP agent, the method table, an editor configuration | F3 |
| `docs/get-started/related-protocols.mdx` | The new first line, the two new verdict kinds, the Planned note removed, the commit pin | F1, F3 |
| `docs/protocol/roadmap.mdx` | Four status rows to built; the open questions on the generic driver, the approval default and the ACP target answered by decisions D1, D2 and D6 | F3 |
| `README.md`, `docs/get-started/architecture.mdx`, `docs/get-started/agents.mdx` | "wire: acp (planned)" becomes built in text and in both diagrams; the status table; the built-in agents | F3 |
| `docs/examples/spec-files.mdx`, `docs/examples/acp-agent.mdx` (new) | ACP spec files, and a walk-through attaching one agent | F1 |
| `docs/docs.json` | Navigation for the new pages | each |

The spec page that says what a second host must offer gains one sentence: the ACP wire and the ACP face are optional features of a host, and `hello` reports the event vocabulary it serves. Diagrams are rendered again with the method the 2026-11-30 audit used. Public pages name agents only as the public pages already do.

## 10. Risks

| Risk | What limits it |
|---|---|
| ACP v2 is a Preview and can change under a pinned schema | v1 is the default surface. The reader is tolerant and keeps unknown variants whole. A schema refresh fails A02, A03 and A06 until each new row is handled |
| The host now reads files and starts processes for an agent | The agent is already a local process with those rights. The new door is still closed by the root set, by declaring write and terminal only under presets that allow them, and by clauses A08 and A09. P6 is security-class |
| A caller on another machine approves what it should not | `request_answer` is `operate`, and an allow needs the caller's preset ceiling to allow that kind |
| MCP server secrets land in a thread record or an event | They are kept and masked as handed values are; A12 checks the masking |
| Two event families double the log's answer text | Measured in P2. Retention was already open in PR sisyphuslabs/omo-harness-skill#39 and stays a follow-up |
| An existing caller sees a changed stream | The default stream is byte-identical; goldens and the mixed-version test are the gate |
| `agy-acp` regresses when it moves | Its three test files stay the gate. One behaviour changes on purpose: under `accept-edits` a file change agy still asks about is allowed by the table, where today it is declined, and a test that pins the old answer changes with it |
| A capability the probe kept is stale after an agent upgrade | The cache key is the binary's identity, and an answer without one expires in a day. The runner reads `initialize` again at each start and refuses a turn whose capability is gone |
| Live proofs cost model calls and can flake | One live run per agent per milestone; recordings replay in the suite; decision D9 |
| The editor proof cannot run headless | R07 gates; R08 is evidence when it can run |
| The work is large for one lane | The seams of section 5.2 let P1, P2 and P4 run beside each other, and P8 beside P7 |
| A lane still working on PR sisyphuslabs/omo-harness-skill#39 collides with P2 | The lead retires that lane or hands it P2 before P2 starts |

## 11. Not in this plan

- The calls only the T3 Code table asks for: `thread_compact`, `thread_continue`, `thread_queue`, `background_await`, `thread_handoff`, `thread_rewind` and `submit_output`. No ACP row needs them.
- Request events for the dedicated drivers. They keep answering by preset through their own hook.
- New frames on the agent's FAP wire. A `fap: 1` agent cannot raise a request or report a plan after this plan either; that is a FAP wire revision.
- A host process that outlives a runner, and with it work an agent starts with no prompt (issue #9).
- The 25 deferred unstable rows of Appendix B.
- Hooks, the dependency graph and fleet-scope events of PR sisyphuslabs/omo-harness-skill#39.

## 12. Appendix A: every stable row

198 rows. "Today" is the verdict in `references/coverage-acp.md` at `a9cdf58`. "Slice" is the slice that row is planned in, or `kept` for a row that already has a verdict and is re-proved on the generic wire. "Proof" names the clause of section 7.

### v1: methods the client calls on the agent (13)

| Row | Today | Slice | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v1:agent:authenticate` | planned `A4` | A4 | `call account_login` | P9: new call; an `agent` method is sent as `authenticate`, a `terminal` method answers the argv to run | A11 |
| `v1:agent:initialize` | call `harnesses` | kept | `call harnesses` | P5: the probe and every runner start send it; the row of `harnesses()` carries the negotiated version and the mapped capabilities | A01 |
| `v1:agent:logout` | planned `A4` | A4 | `call account_logout` | P9: new call, sent only when `auth.logout` is advertised | A11 |
| `v1:agent:session/cancel` | call `thread_interrupt` | kept | `call thread_interrupt` | P5: sent as the notification; every pending permission is answered `cancelled` first | A13 |
| `v1:agent:session/close` | call `thread_close` | kept | `call thread_close` | P5: sent before the child stops, on v1 only when `sessionCapabilities.close` is advertised | A04 |
| `v1:agent:session/delete` | planned `A4` | A4 | `call session_delete` | P9: new call, gated by the delete capability | A17 |
| `v1:agent:session/list` | planned `A4` | A4 | `call sessions` | P9: new call with `cwd` and cursor paging; `thread_create({ session })` adopts a listed one | A17 |
| `v1:agent:session/load` | planned `A3` | A3 | `host src/wire/acp/session.ts` | P5: the resume path of an agent with `loadSession` and no `resume`; replayed updates are not this turn's events. P9: adoption replays them into the log | A04 |
| `v1:agent:session/new` | call `thread_create` | kept | `call thread_create` | P5 sends it; P6 adds `mcp_servers`, `system_prompt` and additional directories | A04 |
| `v1:agent:session/prompt` | call `thread_send` | kept | `call thread_send` | P4 adds content blocks; P5 sends it, and its reply ends the turn | A05 |
| `v1:agent:session/resume` | host `src/drivers/agy-acp.ts` | kept | `host src/wire/acp/session.ts` | P5: re-pointed from `drivers/agy-acp.ts`; preferred over `session/load` when advertised | A04 |
| `v1:agent:session/set_config_option` | planned `A4` | A4 | `call thread_config_set` | P9: new call; model, reasoning and preset become three categories of it | A14 |
| `v1:agent:session/set_mode` | planned `A4` | A4 | `call thread_config_set` | P9: the `mode` category on an agent that has modes and no mode option | A14 |

### v1: methods the agent calls on the client (11)

| Row | Today | Slice | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v1:client:elicitation/complete` | planned `A3` | A3 | `host src/wire/acp/elicitation.ts` | P6: resolves the URL-mode request | A10 |
| `v1:client:elicitation/create` | planned `A3` | A3 | `host src/wire/acp/elicitation.ts` | P6: raised as a `request` event of kind `elicitation` | A10 |
| `v1:client:fs/read_text_file` | planned `A3` | A3 | `host src/wire/acp/fs.ts` | P6: read inside the thread's root set, with `line` and `limit` | A08 |
| `v1:client:fs/write_text_file` | planned `A3` | A3 | `host src/wire/acp/fs.ts` | P6: written inside the root set, declared only under a preset that allows file changes | A08 |
| `v1:client:session/request_permission` | host `src/driver-kit/acp-frames.ts` | kept | `host src/wire/acp/permission.ts` | P6: raised as a `request` event; a caller or the preset answers; re-pointed from `driver-kit/acp-frames.ts` | A07 |
| `v1:client:session/update` | host `src/driver-kit/acp-frames.ts` | kept | `host src/wire/acp/updates.ts` | P5: re-pointed from `driver-kit/acp-frames.ts`; every variant folds to one event | A06 |
| `v1:client:terminal/create` | planned `A3` | A3 | `host src/wire/acp/terminal.ts` | P6: a child process of the runner, declared only under a preset that allows commands | A09 |
| `v1:client:terminal/kill` | planned `A3` | A3 | `host src/wire/acp/terminal.ts` | P6: ends the process and keeps the terminal readable | A09 |
| `v1:client:terminal/output` | planned `A3` | A3 | `host src/wire/acp/terminal.ts` | P6: retained output with the byte limit and `truncated` | A09 |
| `v1:client:terminal/release` | planned `A3` | A3 | `host src/wire/acp/terminal.ts` | P6: ends and forgets it; every terminal is released when the session closes | A09 |
| `v1:client:terminal/wait_for_exit` | planned `A3` | A3 | `host src/wire/acp/terminal.ts` | P6: answered at exit, or `-32800` when the agent cancels the request | A09 |

### v1: protocol methods (1)

| Row | Today | Slice | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v1:protocol:$/cancel_request` | planned `A3` | A3 | `host src/wire/acp/jsonrpc.ts` | P5 sends it for a request of its own that an interrupt or close overtakes; P6 honors it for a request the agent made | A13 |

### v1: `session/update` variants (19)

| Row | Today | Slice | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v1:SessionUpdate:agent_message_chunk` | event `text` | kept | `event message_chunk` | P2 kind, P5 fold; the legacy `assistant` line stays | A06, R02 |
| `v1:SessionUpdate:agent_thought_chunk` | event `thinking` | kept | `event message_chunk` | P2 kind, P5 fold; the legacy `thinking` line stays | A06, R02 |
| `v1:SessionUpdate:available_commands_update` | planned `A3` | A3 | `event commands` | P2 kind, P5 fold | A06, R02 |
| `v1:SessionUpdate:compaction_summary_chunk` | planned `A3` | A3 | `event compaction_chunk` | P2 kind, P5 fold | A06, R02 |
| `v1:SessionUpdate:compaction_update` | planned `A3` | A3 | `event compaction` | P2 kind, P5 fold | A06, R02 |
| `v1:SessionUpdate:config_option_update` | planned `A3` | A3 | `event config` | P2 kind, P5 fold | A06, R02 |
| `v1:SessionUpdate:current_mode_update` | planned `A3` | A3 | `event config` | P2 kind, P5 fold | A06, R02 |
| `v1:SessionUpdate:notice` | planned `A3` | A3 | `event notice` | P2 kind, P5 fold | A06, R02 |
| `v1:SessionUpdate:plan` | planned `A3` | A3 | `event plan` | P2 kind, P5 fold | A06, R02 |
| `v1:SessionUpdate:plan_removed` | planned `A3` | A3 | `event plan_removed` | P2 kind, P5 fold | A06, R02 |
| `v1:SessionUpdate:plan_update` | planned `A3` | A3 | `event plan` | P2 kind, P5 fold | A06, R02 |
| `v1:SessionUpdate:session_info_update` | planned `A3` | A3 | `event info` | P2 kind, P5 fold | A06, R02 |
| `v1:SessionUpdate:session_message` | planned `A3` | A3 | `event peer_message` | P2 kind, P5 fold | A06, R02 |
| `v1:SessionUpdate:session_message_chunk` | planned `A3` | A3 | `event peer_message_chunk` | P2 kind, P5 fold | A06, R02 |
| `v1:SessionUpdate:subagent_update` | planned `A3` | A3 | `event subagent` | P2 kind, P5 fold | A06, R02 |
| `v1:SessionUpdate:tool_call` | event `tool_start` | kept | `event tool_call` | P2 kind, P5 fold; the legacy `tool` lines stay | A06, R02 |
| `v1:SessionUpdate:tool_call_update` | event `tool_end` | kept | `event tool_call` | P2 kind, P5 fold; the legacy `tool` lines stay | A06, R02 |
| `v1:SessionUpdate:usage_update` | planned `A3` | A3 | `event usage` | P2 kind, P5 fold | A06, R02 |
| `v1:SessionUpdate:user_message_chunk` | planned `A3` | A3 | `event message_chunk` | P2 kind, P5 fold | A06, R02 |

### v1: content blocks (5)

| Row | Today | Slice | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v1:ContentBlock:audio` | planned `A3` | A3 | `call thread_send` | P4: `content` takes the block; P5 sends it, gated by the audio capability | A05, R03 |
| `v1:ContentBlock:image` | planned `A3` | A3 | `call thread_send` | P4: `content` takes the block; P5 sends it, gated by the image capability | A05, R03 |
| `v1:ContentBlock:resource` | planned `A3` | A3 | `call thread_send` | P4: `content` takes the block; P5 sends it, gated by the embedded-context capability | A05, R03 |
| `v1:ContentBlock:resource_link` | planned `A3` | A3 | `call thread_send` | P4: `content` takes the block; P5 sends it, and no capability gates it | A05, R03 |
| `v1:ContentBlock:text` | call `thread_send` | kept | `call thread_send` | P5: sent as today | A05 |

### v1: agent capability fields (33)

| Row | Today | Slice | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v1:AgentCapabilities:_meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:auth` | planned `A3` | A3 | `capability account` | P5: read at `initialize`; decides `account` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:auth._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:auth.logout` | planned `A3` | A3 | `capability account.logout` | P5: read at `initialize`; decides `account.logout` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:auth.logout._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:loadSession` | planned `A3` | A3 | `capability resume` | P5: read at `initialize`; decides `resume` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:mcpCapabilities` | planned `A3` | A3 | `capability mcp` | P5: read at `initialize`; decides `mcp` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:mcpCapabilities._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:mcpCapabilities.http` | planned `A3` | A3 | `capability mcp.http` | P5: read at `initialize`; decides `mcp.http` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:mcpCapabilities.sse` | planned `A3` | A3 | `capability mcp.sse` | P5: read at `initialize`; decides `mcp.sse` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:promptCapabilities` | planned `A3` | A3 | `capability content` | P5: read at `initialize`; decides `content` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:promptCapabilities._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:promptCapabilities.audio` | planned `A3` | A3 | `capability content.audio` | P5: read at `initialize`; decides `content.audio` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:promptCapabilities.embeddedContext` | planned `A3` | A3 | `capability content.resource` | P5: read at `initialize`; decides `content.resource` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:promptCapabilities.image` | planned `A3` | A3 | `capability content.image` | P5: read at `initialize`; decides `content.image` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:sessionCapabilities` | planned `A3` | A3 | `capability sessions` | P5: read at `initialize`; decides `sessions` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:sessionCapabilities._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:sessionCapabilities.additionalDirectories` | planned `A3` | A3 | `capability add_dirs` | P5: read at `initialize`; decides `add_dirs` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:sessionCapabilities.additionalDirectories._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:sessionCapabilities.close` | planned `A3` | A3 | `capability close` | P5: read at `initialize`; decides `close` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:sessionCapabilities.close._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:sessionCapabilities.delete` | planned `A3` | A3 | `capability sessions.delete` | P5: read at `initialize`; decides `sessions.delete` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:sessionCapabilities.delete._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:sessionCapabilities.list` | planned `A3` | A3 | `capability sessions.list` | P5: read at `initialize`; decides `sessions.list` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:sessionCapabilities.list._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:sessionCapabilities.resume` | planned `A3` | A3 | `capability resume` | P5: read at `initialize`; decides `resume` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:sessionCapabilities.resume._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:sessionCapabilities.systemPrompt` | planned `A3` | A3 | `capability system_prompt` | P5: read at `initialize`; decides `system_prompt` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:sessionCapabilities.systemPrompt._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:sessionCapabilities.systemPrompt.mode` | planned `A3` | A3 | `capability system_prompt.modes` | P5: read at `initialize`; decides `system_prompt.modes` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:sessionCapabilities.systemPrompt.mode._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:sessionCapabilities.systemPrompt.mode.override` | planned `A3` | A3 | `capability system_prompt.override` | P5: read at `initialize`; decides `system_prompt.override` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:sessionCapabilities.systemPrompt.mode.override._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |

### v1: client capability fields (27)

| Row | Today | Slice | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v1:ClientCapabilities:_meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v1:ClientCapabilities:auth` | planned `A3` | A3 | `capability served` | P6: declared when the agent's command can be handed to a person as a login | A02 |
| `v1:ClientCapabilities:auth._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v1:ClientCapabilities:auth.terminal` | planned `A3` | A3 | `capability served` | P6: declared; `account_login` answers the argv of a terminal method | A02 |
| `v1:ClientCapabilities:elicitation` | planned `A3` | A3 | `capability served` | P6: declared; an elicitation is a `request` event | A02 |
| `v1:ClientCapabilities:elicitation._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v1:ClientCapabilities:elicitation.form` | planned `A3` | A3 | `capability served` | P6: declared | A02 |
| `v1:ClientCapabilities:elicitation.form._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v1:ClientCapabilities:elicitation.url` | planned `A3` | A3 | `capability served` | P6: declared | A02 |
| `v1:ClientCapabilities:elicitation.url._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v1:ClientCapabilities:fs` | planned `A3` | A3 | `capability served` | P6: declared; the host answers on the agent's machine | A02 |
| `v1:ClientCapabilities:fs._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v1:ClientCapabilities:fs.readTextFile` | planned `A3` | A3 | `capability served` | P6: declared under every preset | A02 |
| `v1:ClientCapabilities:fs.writeTextFile` | planned `A3` | A3 | `capability served` | P6: declared only when the preset allows `file_change` | A02 |
| `v1:ClientCapabilities:plan` | planned `A3` | A3 | `capability display` | P5: declared; plans are `plan` events | A02 |
| `v1:ClientCapabilities:plan._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v1:ClientCapabilities:session` | planned `A3` | A3 | `capability display` | P5: declared | A02 |
| `v1:ClientCapabilities:session._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v1:ClientCapabilities:session.compaction` | planned `A3` | A3 | `capability display` | P5: declared; `compaction` events | A02 |
| `v1:ClientCapabilities:session.configOptions` | planned `A3` | A3 | `capability display` | P5: declared; `config` events | A02 |
| `v1:ClientCapabilities:session.configOptions._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v1:ClientCapabilities:session.configOptions.boolean` | planned `A3` | A3 | `capability display` | P5: declared | A02 |
| `v1:ClientCapabilities:session.configOptions.boolean._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v1:ClientCapabilities:session.notices` | planned `A3` | A3 | `capability display` | P5: declared; `notice` events | A02 |
| `v1:ClientCapabilities:subagents` | planned `A3` | A3 | `capability display` | P5: declared; `subagent` events | A02 |
| `v1:ClientCapabilities:subagents._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v1:ClientCapabilities:terminal` | planned `A3` | A3 | `capability served` | P6: declared only when the preset allows `command` | A02 |

### v2: methods the client calls on the agent (13)

| Row | Today | Slice | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v2:agent:auth/login` | planned `A4` | A4 | `call account_login` | P9: the same call on the v2 surface | A11 |
| `v2:agent:auth/logout` | planned `A4` | A4 | `call account_logout` | P9: the same call on the v2 surface, offered whenever `authMethods` is non-empty | A11 |
| `v2:agent:initialize` | call `harnesses` | kept | `call harnesses` | P7: sent with `info` and `capabilities`; the probe keeps the v2 answer beside the v1 one | A01 |
| `v2:agent:session/cancel` | call `thread_interrupt` | kept | `call thread_interrupt` | P7: sent as the notification; the turn ends at the `idle` state that reports `cancelled` | A13 |
| `v2:agent:session/close` | call `thread_close` | kept | `call thread_close` | P7: always sent before the child stops, since v2 requires the method | A04 |
| `v2:agent:session/delete` | planned `A4` | A4 | `call session_delete` | P9: new call, gated by the delete capability | A17 |
| `v2:agent:session/list` | planned `A4` | A4 | `call sessions` | P9: new call with `cwd` and cursor paging; `thread_create({ session })` adopts a listed one | A17 |
| `v2:agent:session/new` | call `thread_create` | kept | `call thread_create` | P7: the v2 shape; the reply's `configOptions` and `availableCommands` become `config` and `commands` events | A04 |
| `v2:agent:session/prompt` | call `thread_send` | kept | `call thread_send` | P7: carries the content blocks and the turn's idempotency key; the reply only accepts the prompt | A05 |
| `v2:agent:session/resume` | host `src/drivers/agy-acp.ts` | kept | `host src/wire/acp/session.ts` | P7: the only resume path on v2, sent without `replayFrom`; adoption in P9 sends `replayFrom: start` | A04 |
| `v2:agent:session/set_config_option` | planned `A4` | A4 | `call thread_config_set` | P9: new call; model, reasoning and preset become three categories of it | A14 |
| `v2:agent:terminal/cancel` | planned `A4` | A4 | `call entity_cancel` | P9: the same call for a terminal entity | A16 |
| `v2:agent:tool_call/cancel` | planned `A4` | A4 | `call entity_cancel` | P9: new call, refused unless the entity advertises `capabilities.cancel` | A16 |

### v2: methods the agent calls on the client (4)

| Row | Today | Slice | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v2:client:elicitation/complete` | planned `A3` | A3 | `host src/wire/acp/elicitation.ts` | P6, P7: resolves the URL-mode request | A10 |
| `v2:client:elicitation/create` | planned `A3` | A3 | `host src/wire/acp/elicitation.ts` | P6, P7: raised as a `request` event of kind `elicitation` | A10 |
| `v2:client:session/request_permission` | host `src/driver-kit/acp-frames.ts` | kept | `host src/wire/acp/permission.ts` | P7: the v2 shape with `title` and `subject`; raised as a `request` event as on v1 | A07 |
| `v2:client:session/update` | host `src/driver-kit/acp-frames.ts` | kept | `host src/wire/acp/updates.ts` | P7: every v2 variant folds to one event; upserts and chunks keep their entity ids | A06 |

### v2: protocol methods (1)

| Row | Today | Slice | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v2:protocol:$/cancel_request` | planned `A3` | A3 | `host src/wire/acp/jsonrpc.ts` | P5 sends it for a request of its own that an interrupt or close overtakes; P6 honors it for a request the agent made | A13 |

### v2: `session/update` variants (25)

| Row | Today | Slice | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v2:SessionUpdate:agent_message` | planned `A3` | A3 | `event message` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:agent_message_chunk` | event `text` | kept | `event message_chunk` | P2 kind, P7 fold; the legacy `assistant` line stays | A06, R02 |
| `v2:SessionUpdate:agent_thought` | planned `A3` | A3 | `event message` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:agent_thought_chunk` | event `thinking` | kept | `event message_chunk` | P2 kind, P7 fold; the legacy `thinking` line stays | A06, R02 |
| `v2:SessionUpdate:available_commands_update` | planned `A3` | A3 | `event commands` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:compaction_summary_chunk` | planned `A3` | A3 | `event compaction_chunk` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:compaction_update` | planned `A3` | A3 | `event compaction` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:config_option_update` | planned `A3` | A3 | `event config` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:notice` | planned `A3` | A3 | `event notice` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:other` | planned `A8` | A8 | `face R02` | P2 keeps an unknown variant whole as an `other` event; P10 sends it on unchanged | R02 |
| `v2:SessionUpdate:plan_removed` | planned `A3` | A3 | `event plan_removed` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:plan_update` | planned `A3` | A3 | `event plan` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:replay_complete` | planned `A3` | A3 | `event replay_complete` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:session_info_update` | planned `A3` | A3 | `event info` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:session_message` | planned `A3` | A3 | `event peer_message` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:session_message_chunk` | planned `A3` | A3 | `event peer_message_chunk` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:state_update` | planned `A3` | A3 | `event state` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:subagent_update` | planned `A3` | A3 | `event subagent` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:terminal_output_chunk` | planned `A3` | A3 | `event terminal_chunk` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:terminal_update` | planned `A3` | A3 | `event terminal` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:tool_call_content_chunk` | planned `A3` | A3 | `event tool_call_chunk` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:tool_call_update` | event `tool_end` | kept | `event tool_call` | P2 kind, P7 fold; the legacy `tool` lines stay | A06, R02 |
| `v2:SessionUpdate:usage_update` | planned `A3` | A3 | `event usage` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:user_message` | planned `A3` | A3 | `event message` | P2 kind, P7 fold | A06, R02 |
| `v2:SessionUpdate:user_message_chunk` | planned `A3` | A3 | `event message_chunk` | P2 kind, P7 fold | A06, R02 |

### v2: content blocks (6)

| Row | Today | Slice | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v2:ContentBlock:audio` | planned `A3` | A3 | `call thread_send` | P4: `content` takes the block; P7 sends it, gated by the audio capability | A05, R03 |
| `v2:ContentBlock:image` | planned `A3` | A3 | `call thread_send` | P4: `content` takes the block; P7 sends it, gated by the image capability | A05, R03 |
| `v2:ContentBlock:other` | planned `A8` | A8 | `face R03` | P4 accepts an unknown block as opaque JSON; P7 carries it on v2; P10 forwards it | R03 |
| `v2:ContentBlock:resource` | planned `A3` | A3 | `call thread_send` | P4: `content` takes the block; P7 sends it, gated by the embedded-context capability | A05, R03 |
| `v2:ContentBlock:resource_link` | planned `A3` | A3 | `call thread_send` | P4: `content` takes the block; P7 sends it, and no capability gates it | A05, R03 |
| `v2:ContentBlock:text` | call `thread_send` | kept | `call thread_send` | P7: sent as on v1 | A05 |

### v2: agent capability fields (29)

| Row | Today | Slice | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v2:AgentCapabilities:_meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:auth` | planned `A3` | A3 | `capability account` | P7: read at `initialize`; decides `account` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:auth._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session` | planned `A3` | A3 | `capability sessions` | P7: read at `initialize`; decides `sessions` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.additionalDirectories` | planned `A3` | A3 | `capability add_dirs` | P7: read at `initialize`; decides `add_dirs` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.additionalDirectories._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.delete` | planned `A3` | A3 | `capability sessions.delete` | P7: read at `initialize`; decides `sessions.delete` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.delete._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.mcp` | planned `A3` | A3 | `capability mcp` | P7: read at `initialize`; decides `mcp` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.mcp._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.mcp.http` | planned `A3` | A3 | `capability mcp.http` | P7: read at `initialize`; decides `mcp.http` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.mcp.http._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.mcp.stdio` | planned `A3` | A3 | `capability mcp.stdio` | P7: read at `initialize`; decides `mcp.stdio` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.mcp.stdio._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.prompt` | planned `A3` | A3 | `capability content` | P7: read at `initialize`; decides `content` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.prompt._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.prompt.audio` | planned `A3` | A3 | `capability content.audio` | P7: read at `initialize`; decides `content.audio` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.prompt.audio._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.prompt.embeddedContext` | planned `A3` | A3 | `capability content.resource` | P7: read at `initialize`; decides `content.resource` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.prompt.embeddedContext._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.prompt.image` | planned `A3` | A3 | `capability content.image` | P7: read at `initialize`; decides `content.image` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.prompt.image._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.systemPrompt` | planned `A3` | A3 | `capability system_prompt` | P7: read at `initialize`; decides `system_prompt` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.systemPrompt._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.systemPrompt.mode` | planned `A3` | A3 | `capability system_prompt.modes` | P7: read at `initialize`; decides `system_prompt.modes` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.systemPrompt.mode._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.systemPrompt.mode.override` | planned `A3` | A3 | `capability system_prompt.override` | P7: read at `initialize`; decides `system_prompt.override` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.systemPrompt.mode.override._meta` | planned `A8` | A8 | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |

### v2: client capability fields (11)

| Row | Today | Slice | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v2:ClientCapabilities:_meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v2:ClientCapabilities:auth` | planned `A3` | A3 | `capability served` | P7: declared when the agent's command can be handed to a person as a login | A02 |
| `v2:ClientCapabilities:auth._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v2:ClientCapabilities:auth.terminal` | planned `A3` | A3 | `capability served` | P7: declared; `account_login` answers the argv of a terminal method | A02 |
| `v2:ClientCapabilities:auth.terminal._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v2:ClientCapabilities:elicitation` | planned `A3` | A3 | `capability served` | P7: declared; an elicitation is a `request` event | A02 |
| `v2:ClientCapabilities:elicitation._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v2:ClientCapabilities:elicitation.form` | planned `A3` | A3 | `capability served` | P7: declared | A02 |
| `v2:ClientCapabilities:elicitation.form._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v2:ClientCapabilities:elicitation.url` | planned `A3` | A3 | `capability served` | P7: declared | A02 |
| `v2:ClientCapabilities:elicitation.url._meta` | planned `A8` | A8 | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |

## 13. Appendix B: every unstable row

93 rows. 68 are taken and 25 are deferred. An unstable row is not counted in the first line, and the generator still refuses one without a verdict.

Deferred groups:

- `U1`, 6 rows: MCP over ACP (`mcp/message` both ways and its capability). It is a draft RFD for a single MCP revision, and a stdio MCP server already reaches every agent.
- `U2`, 8 rows: `providers/*`. The calls carry model endpoints and header secrets, and wait on sealed hand-over of secrets across a link.
- `U3`, 6 rows: `session/archive` and `session/unarchive`. FAP has one archived state and `thread_close` owns it; a second meaning is a FAP decision.
- `U4`, 4 rows: `proxy/*`. Proxy chains are an RFD, and the face is an agent, not a conductor.
- `U5`, 1 row: v1's `session/status`. On v1 it says whether the agent holds a session, not whether a turn ended (v1's prompt reply ends a turn), so it cannot tell a cut turn finished. Recovery through `session/status` is wired on v2 only (`src/wire/acp/spec.ts`, decided in P7).

### v1: methods the client calls on the agent (11)

| Row | Today | Decision | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v1:agent:auth/status` | planned `A4` | take | `call harnesses` | P9: `harnesses({ account: true })` reads sign-in through it when `auth.status` is advertised | A11 |
| `v1:agent:mcp/message` | planned `A4` | defer U1 | `planned U1` | deferred: MCP over ACP is a draft RFD for one MCP revision; stdio servers already reach every agent | - |
| `v1:agent:providers/disable` | planned `A4` | defer U2 | `planned U2` | deferred: carries endpoints and header secrets; waits on sealed hand-over | - |
| `v1:agent:providers/list` | planned `A4` | defer U2 | `planned U2` | deferred: as providers/set | - |
| `v1:agent:providers/set` | planned `A4` | defer U2 | `planned U2` | deferred: carries endpoints and header secrets; waits on sealed hand-over | - |
| `v1:agent:session/archive` | planned `A4` | defer U3 | `planned U3` | deferred: FAP has one archived state, owned by `thread_close` | - |
| `v1:agent:session/fork` | call `thread_create` | take | `call thread_create` | P9: `fork_from` uses it when the fork capability is advertised | A04 |
| `v1:agent:session/options` | planned `A4` | take | `call models` | P9: lists model and option values without opening a session | A14 |
| `v1:agent:session/set_title` | call `thread_rename` | take | `call thread_rename` | P9: the new name is also sent to the agent when the title capability is advertised | A14 |
| `v1:agent:session/status` | planned `A4` | defer U5 | `planned U5` | deferred: on v1 it says whether the agent holds a session, not whether a turn ended; only v2 recovers through it (P7) | - |
| `v1:agent:session/unarchive` | planned `A4` | defer U3 | `planned U3` | deferred: as session/archive | - |

### v1: methods the agent calls on the client (2)

| Row | Today | Decision | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v1:client:auth/status_update` | planned `A3` | take | `host src/wire/acp/auth.ts` | P9: refreshes the kept sign-in state and says a sign-out as a `notice` | A11 |
| `v1:client:mcp/message` | planned `A3` | defer U1 | `planned U1` | deferred: MCP over ACP is a draft RFD for one MCP revision; stdio servers already reach every agent | - |

### v1: proxy methods (2)

| Row | Today | Decision | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v1:proxy:proxy/initialize` | planned `A8` | defer U4 | `planned U4` | deferred: proxy chains are an RFD; the face is an agent, not a conductor | - |
| `v1:proxy:proxy/successor` | planned `A8` | defer U4 | `planned U4` | deferred: as proxy/initialize | - |

### v1: `session/update` variants (2)

| Row | Today | Decision | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v1:SessionUpdate:cursor_update` | planned `A3` | take | `event other` | P2 kind, P5 fold: kept whole as an `other` event until ACP makes it stable | A06, R02 |
| `v1:SessionUpdate:prompt_suggestions_update` | planned `A3` | take | `event other` | P2 kind, P5 fold: kept whole as an `other` event until ACP makes it stable | A06, R02 |

### v1: agent capability fields (15)

| Row | Today | Decision | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v1:AgentCapabilities:auth.status` | planned `A3` | take | `capability account.status` | P5: read at `initialize`; decides `account.status` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:auth.status._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:mcpCapabilities.acp` | planned `A3` | defer U1 | `planned U1` | deferred with its methods (U1) | - |
| `v1:AgentCapabilities:providers` | planned `A3` | defer U2 | `planned U2` | deferred with its methods (U2) | - |
| `v1:AgentCapabilities:providers._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:sessionCapabilities.archive` | planned `A3` | defer U3 | `planned U3` | deferred with its methods (U3) | - |
| `v1:AgentCapabilities:sessionCapabilities.archive._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:sessionCapabilities.fork` | planned `A3` | take | `capability fork` | P5: read at `initialize`; decides `fork` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:sessionCapabilities.fork._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:sessionCapabilities.options` | planned `A3` | take | `capability models` | P5: read at `initialize`; decides `models` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:sessionCapabilities.options._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:sessionCapabilities.status` | planned `A3` | take | `capability recover` | P5: read at `initialize`; decides `recover` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:sessionCapabilities.status._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v1:AgentCapabilities:sessionCapabilities.title` | planned `A3` | take | `capability rename` | P5: read at `initialize`; decides `rename` in the `harnesses()` row and gates what it names | A03 |
| `v1:AgentCapabilities:sessionCapabilities.title._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |

### v1: client capability fields (9)

| Row | Today | Decision | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v1:ClientCapabilities:session.cursors` | planned `A3` | take | `capability display` | P9: declared only when the creating client asks | A02 |
| `v1:ClientCapabilities:session.promptSuggestions` | planned `A3` | take | `capability display` | P9: declared only when the creating client asks | A02 |
| `v1:ClientCapabilities:session.promptSuggestions._meta` | planned `A8` | take | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v1:ClientCapabilities:session.promptSuggestions.audio` | planned `A3` | take | `capability display` | P9: as its parent | A02 |
| `v1:ClientCapabilities:session.promptSuggestions.audio._meta` | planned `A8` | take | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v1:ClientCapabilities:session.promptSuggestions.embeddedContext` | planned `A3` | take | `capability display` | P9: as its parent | A02 |
| `v1:ClientCapabilities:session.promptSuggestions.embeddedContext._meta` | planned `A8` | take | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v1:ClientCapabilities:session.promptSuggestions.image` | planned `A3` | take | `capability display` | P9: as its parent | A02 |
| `v1:ClientCapabilities:session.promptSuggestions.image._meta` | planned `A8` | take | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |

### v2: methods the client calls on the agent (11)

| Row | Today | Decision | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v2:agent:auth/status` | planned `A4` | take | `call harnesses` | P9: `harnesses({ account: true })` reads sign-in through it when `auth.status` is advertised | A11 |
| `v2:agent:mcp/message` | planned `A4` | defer U1 | `planned U1` | deferred: MCP over ACP is a draft RFD for one MCP revision; stdio servers already reach every agent | - |
| `v2:agent:providers/disable` | planned `A4` | defer U2 | `planned U2` | deferred: carries endpoints and header secrets; waits on sealed hand-over | - |
| `v2:agent:providers/list` | planned `A4` | defer U2 | `planned U2` | deferred: as providers/set | - |
| `v2:agent:providers/set` | planned `A4` | defer U2 | `planned U2` | deferred: carries endpoints and header secrets; waits on sealed hand-over | - |
| `v2:agent:session/archive` | planned `A4` | defer U3 | `planned U3` | deferred: FAP has one archived state, owned by `thread_close` | - |
| `v2:agent:session/fork` | call `thread_create` | take | `call thread_create` | P9: `fork_from` uses it when the fork capability is advertised | A04 |
| `v2:agent:session/options` | planned `A4` | take | `call models` | P9: lists model and option values without opening a session | A14 |
| `v2:agent:session/set_title` | call `thread_rename` | take | `call thread_rename` | P9: the new name is also sent to the agent when the title capability is advertised | A14 |
| `v2:agent:session/status` | planned `A4` | take | `host src/wire/acp/recover.ts` | P7: recovery asks it for a turn a dead runner claimed | A15 |
| `v2:agent:session/unarchive` | planned `A4` | defer U3 | `planned U3` | deferred: as session/archive | - |

### v2: methods the agent calls on the client (2)

| Row | Today | Decision | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v2:client:auth/status_update` | planned `A3` | take | `host src/wire/acp/auth.ts` | P9: refreshes the kept sign-in state and says a sign-out as a `notice` | A11 |
| `v2:client:mcp/message` | planned `A3` | defer U1 | `planned U1` | deferred: MCP over ACP is a draft RFD for one MCP revision; stdio servers already reach every agent | - |

### v2: proxy methods (2)

| Row | Today | Decision | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v2:proxy:proxy/initialize` | planned `A8` | defer U4 | `planned U4` | deferred: proxy chains are an RFD; the face is an agent, not a conductor | - |
| `v2:proxy:proxy/successor` | planned `A8` | defer U4 | `planned U4` | deferred: as proxy/initialize | - |

### v2: `session/update` variants (2)

| Row | Today | Decision | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v2:SessionUpdate:cursor_update` | planned `A3` | take | `event other` | P2 kind, P7 fold: kept whole as an `other` event until ACP makes it stable | A06, R02 |
| `v2:SessionUpdate:prompt_suggestions_update` | planned `A3` | take | `event other` | P2 kind, P7 fold: kept whole as an `other` event until ACP makes it stable | A06, R02 |

### v2: content blocks (1)

| Row | Today | Decision | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v2:ContentBlock:skill` | planned `A3` | take | `call thread_send` | P7: carried as an opaque block when `session.prompt.skill` is advertised | A05 |

### v2: agent capability fields (20)

| Row | Today | Decision | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v2:AgentCapabilities:auth.status` | planned `A3` | take | `capability account.status` | P7: read at `initialize`; decides `account.status` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:auth.status._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:providers` | planned `A3` | defer U2 | `planned U2` | deferred with its methods (U2) | - |
| `v2:AgentCapabilities:providers._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.archive` | planned `A3` | defer U3 | `planned U3` | deferred with its methods (U3) | - |
| `v2:AgentCapabilities:session.archive._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.fork` | planned `A3` | take | `capability fork` | P7: read at `initialize`; decides `fork` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.fork._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.mcp.acp` | planned `A3` | defer U1 | `planned U1` | deferred with its methods (U1) | - |
| `v2:AgentCapabilities:session.mcp.acp._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.options` | planned `A3` | take | `capability models` | P7: read at `initialize`; decides `models` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.options._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.prompt.skill` | planned `A3` | take | `capability content.skill` | P7: read at `initialize`; decides `content.skill` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.prompt.skill._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.prompt.skill.inline` | planned `A3` | take | `capability content.skill.inline` | P7: read at `initialize`; decides `content.skill.inline` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.prompt.skill.inline._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.status` | planned `A3` | take | `capability recover` | P7: read at `initialize`; decides `recover` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.status._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |
| `v2:AgentCapabilities:session.title` | planned `A3` | take | `capability rename` | P7: read at `initialize`; decides `rename` in the `harnesses()` row and gates what it names | A03 |
| `v2:AgentCapabilities:session.title._meta` | planned `A8` | take | `face R01` | P5 keeps the agent's raw answer; P10 gives it back at the same path | R01 |

### v2: client capability fields (14)

| Row | Today | Decision | Target verdict | Change | Proof |
|---|---|---|---|---|---|
| `v2:ClientCapabilities:session` | planned `A3` | take | `capability display` | P9: declared only when the creating client asks for one of its markers | A02 |
| `v2:ClientCapabilities:session._meta` | planned `A8` | take | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v2:ClientCapabilities:session.commands` | planned `A3` | take | `capability display` | P9: declared only when the creating client asks | A02 |
| `v2:ClientCapabilities:session.commands._meta` | planned `A8` | take | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v2:ClientCapabilities:session.commands.skill` | planned `A3` | take | `capability display` | P9: as its parent | A02 |
| `v2:ClientCapabilities:session.commands.skill._meta` | planned `A8` | take | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v2:ClientCapabilities:session.promptSuggestions` | planned `A3` | take | `capability display` | P9: declared only when the creating client asks | A02 |
| `v2:ClientCapabilities:session.promptSuggestions._meta` | planned `A8` | take | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v2:ClientCapabilities:session.promptSuggestions.audio` | planned `A3` | take | `capability display` | P9: as its parent | A02 |
| `v2:ClientCapabilities:session.promptSuggestions.audio._meta` | planned `A8` | take | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v2:ClientCapabilities:session.promptSuggestions.embeddedContext` | planned `A3` | take | `capability display` | P9: as its parent | A02 |
| `v2:ClientCapabilities:session.promptSuggestions.embeddedContext._meta` | planned `A8` | take | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
| `v2:ClientCapabilities:session.promptSuggestions.image` | planned `A3` | take | `capability display` | P9: as its parent | A02 |
| `v2:ClientCapabilities:session.promptSuggestions.image._meta` | planned `A8` | take | `face R01` | P9 takes the creating client's metadata in `thread_create({ client })`; the wire declares it at the same path | R01 |
