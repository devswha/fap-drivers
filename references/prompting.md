# Briefing a child

How to write the first message of a thread, what to hand over, how to correct a result, and what differs per harness.

## The shape of a brief

`brief(input)` renders the message for you. Its fields:

| Field | Holds |
|---|---|
| `goal` | What to build, in one or two sentences. Required |
| `context` | Facts the child cannot derive: product, stack, where things live, what exists |
| `contract` | The design you settled: types, signatures, API shapes, state, file layout |
| `files` | `{ edit, read, forbidden }`: the files it may change, may read, must leave alone |
| `constraints` | Hard limits, one string each |
| `verify` | Commands that must exit 0 before it finishes |
| `visual` | `{ url, out_dir, widths? }`: pages to screenshot, at 390 and 1440 px unless `widths` says otherwise |
| `done` | The acceptance criteria you will check afterwards |
| `task`, `attempt` | The task id the child works and which try this is (1 for the first) |
| `waits_for` | What must be finished before the work that depends on it starts |
| `reuse` | What is already done or installed and must be reused, not redone |
| `report` | `{ to, result_file? }`: where the child reports, and the file it writes the same report into |

The rendered text puts the material first and the task last, each part in its own tag; a field left out renders nothing:

```text
<lane> <waits_for> <reuse> <context> <contract> <files> <constraints> <verification> <acceptance> <result> <task> <rules>
```

`<lane>` holds `task` and `attempt`, and `<result>` holds `report`. To keep two children off one PR, branch or file, pass those resources to `thread_create` as `writes` as well: the brief tells the child, `writes` makes a second live writer impossible (`references/sdk.md` section 4).

`<rules>` is generated from what you filled in: build exactly to the contract and report where it cannot be met; change only the listed files; run every verification command and report each exit code, with a check not run listed as unverified; end with files changed, commands and exit codes, screenshot paths, deviations and what could not be verified.

Write a brief by hand only when the task does not fit these fields, and keep the same order.

## What goes in

- **The goal, plainly.** "Implement parseCsv in src/csv.ts so the tests pass." Emphasis, urgency and a persona line add nothing.
- **Facts, not your reasoning.** The child cannot see your conversation. Give the stack, the paths, the command that runs the tests, the existing code it should match. Leave out how you reached the design.
- **The contract as code where you can.** A signature and a file list leave no room. "A clean, reusable parser" hands the design decision to the child.
- **The files.** Without `files.edit` it explores and edits what it finds.
- **A way to check itself.** A test, a build or a type check it can run and iterate on is the best guard on its output. If none exists, write the test yourself first, or accept that you are the only check.
- **What was said only in this turn.** The child may read your session through the parent pointer, but one sentence in the brief is faster and surer than a transcript search.
- **No secrets.** A message is written to the thread's `request.json`, and the `omo` harness carries it on a command line. Pass a credential through the environment and name the variable.
- **At most 32768 bytes.** Put a long specification in a file and name the file.

## Ask for the answer as data

Pass `json_schema: REPORT_SCHEMA` to `thread_create`. Each turn's final answer must then carry `status` (`delivered`, `partial` or `blocked`; a child never says done), `summary`, `files_changed`, `commands` (each `{ command, exit_code, ran, failed, input_hash, valid_until }`), `screenshots`, `deviations` and `unverified`, and `parseReport(read.turn.structured_output)` returns it typed, or `undefined` when it does not fit. Whether the report counts as done is `lane_accept`'s answer, not the child's (`references/sdk.md` section 12).

How the schema reaches the child depends on the harness:

- **native** (`agy`, `claude`, `codex`): the harness's own flag enforces it. For codex a final answer that is not valid JSON ends the turn as `error`.
- **prompted** (`omp`, `omo`, `omo-compatible`): every turn's message gets a line asking for one JSON value that satisfies the schema, in a fenced `json` block at the end of the reply, followed by the schema. Only the last fenced block is parsed, or the whole answer when there is none. A block that does not parse leaves `structured_output` unset and sets `structured_error`.

## What to hand over, and what to keep

| Hand over | Keep |
|---|---|
| An implementation behind an interface you wrote | The interface, the data model, the invariants |
| A page, a component, styles, motion | The component tree and its props |
| Boilerplate, scaffolding, config from a known template | The choice of stack or dependency |
| The same edit across many files | The exact definition of the edit |
| A script with a stated input and output | Its failure handling, when failure matters |
| The same build or test on another machine | Reading what it found |
| | Concurrency, security, migrations, anything irreversible |

## Bigger tasks: explore, plan, build

A change you cannot yet write a contract for can still go through a child, in two threads:

1. `thread_create({ harness, permission_preset: "read-only", prompt: "Explore how X works and write an implementation plan for Y. Change nothing." })`, on a harness that offers `read-only` (agy, claude, codex).
2. Read the plan and correct it. The corrected plan is your contract.
3. Create a new thread with the default `full-access` and a brief built from that contract.

## Correcting a result

Send evidence, not a verdict. "The parser is broken" restarts the guessing. This does not:

```text
bun test src/csv.test.ts exits 1:
  quoted newline: expected 2 rows, got 3
The contract says a quoted field may hold a newline.
Fix parseCsv in src/csv.ts. Change nothing else. Then run: bun test src/csv.test.ts
```

Send unrelated problems in separate messages. A message sent while a turn runs is queued behind it (`follow_up`). On a harness with steer (`omp`, `omo`, `omo-compatible`), `delivery: "steer"` puts it into the running turn instead; on the others, `thread_interrupt` first and send again. A queued message you want to replace is withdrawn with `thread_retract({ thread, turn_id })` before the correction is sent, so the wrong one never runs. Two corrections that do not land mean the contract was too loose or the task was the wrong one to hand over: take it back.

## What the child already has

- **Parent pointer.** The id of the omo session that started it (`parent: "auto"`), so "as discussed" can be looked up.
- **Memory and skills.** For `index` and `skill-dir` harnesses, an index of omo's memory folders for the working directory and the home, and every skill under the skill roots except `fap-drivers`, `omo-harness`, and `omo-agy`, as pointers. `handover: { include: [...] }` narrows the skills; `handover: "none"` hands none. `skills: [...]` makes the first turn activate the named ones. `native` harnesses (`omo`, `omo-compatible`) use omo's own skills and memory and get only the parent pointer.
- **Permissions.** `full-access` by default: every tool call is approved.

Do not paste memory or conversation into the brief.

## Per harness

- **agy.** Strong on frontend and visual work. Context arrives as pointer skills in an added folder, which costs input tokens on every turn; narrow `handover` for a small job. `models()` lists what the account can run.
- **claude.** Context arrives as a system-prompt appendix on every launch. An alias such as `opus` resolves to a full model id; the thread logs the one that ran.
- **codex.** Context heads the first message only. No `accept-edits` preset. Reasoning `off` maps to codex's `none`.
- **omp.** Only `full-access`. Steer works. Model names go through omp's fuzzy match.
- **omo.** A full omo session: it has omo's own skills and memory. Its message is visible in this machine's process list while it is sent. The reasoning level is fixed when the session opens; to change it, close the thread and create another.
- **omo-compatible.** The same wire as omo in a local process; pass `bins: { "omo-compatible": "<path to senpi or pi>" }` for another binary.

## What not to write

- A persona line ("You are a senior engineer"). The harness has its own system prompt.
- A request for a visible reasoning outline. Current models reason on their own.
- A request to print JSON in prose. Use `json_schema`.
- A long list of prohibitions. Say what the result is, and list only limits that are real.
