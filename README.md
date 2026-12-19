# omo-harness

Run coding agents as background children of an agent: agy, Claude Code, Codex, omp, omo, or any
agent attached through FAP (for agent protocol), on this machine or on a named one.

The calls have the shape of omo's thread tools: `thread_create`, `thread_send`, `thread_read`,
`thread_interrupt`, `thread_close`, `thread_list` and the rest, each answering
`{ kind: "ok", ... }` or `{ kind: "error", error: { code, message, next_action? } }`. The interface
starts from a machine: `harness.device(name)` is the client of one machine, `harness.here` is this
one, and `harnesses()` says which agents that machine can run. Every create and send answers with
a receipt whose `watch_command` wakes the caller when the turn ends, so nothing polls.

## Install

Requirements: [Bun](https://bun.com) 1.4 or newer, and at least one harness installed and signed
in. macOS and Linux.

```sh
gh repo clone sisyphuslabs/omo-harness-skill ~/.omo-harness-skill-src
mkdir -p ~/.agents/skills
ln -sfn ~/.omo-harness-skill-src ~/.agents/skills/omo-harness
```

Nothing is built: the SDK has no runtime dependency and Bun runs the TypeScript sources directly.
To put the skill on another machine, call `harness.device("build-box").install()`.

## Limiting what a machine runs

By default a machine answers every call and runs threads at any preset. To limit it, write
`~/.config/omo-harness/access.json` on that machine:

```json
{ "access": "operate", "preset_ceiling": "auto" }
```

- `access` is `read` (reads only), `operate` (thread calls, but no `install`) or `full`.
- `preset_ceiling` is the most permissive preset a thread there may run with: `full-access`,
  `auto`, `accept-edits` or `read-only`. Below `full-access`, `extra_args`, `checks` and handed
  names that steer the agent (`FAP_*`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, model overrides) are
  refused, and a create that names no preset gets the harness's default kept under the ceiling.
- A field left out stays at the top. The file is read on every call, and again as each queued
  turn starts: a turn queued before `preset_ceiling` dropped under its thread ends `error` with
  the `scope_denied` a new send gets, its harness never started. A running turn goes on.
- **A file that cannot be read or parsed fails closed**: the machine answers read calls only and
  runs no thread above `read-only` until it is fixed, and every refusal says what is wrong with it.

A call above a ceiling is refused with `scope_denied` (`details.reason` is `access_ceiling` or
`preset_ceiling`) on every face: the SDK, `cli.ts`, the MCP server and calls from other machines,
which also refuse it before sending once they have seen the machine's `hello`. Only the machine's
own environment can point at another file (`OMO_HARNESS_ACCESS_CONFIG`); a caller cannot.

## Example

```js
const { connect } = await import(`${process.env.HOME}/.agents/skills/omo-harness/scripts/sdk.ts`)
const harness = connect()

const far = harness.device("build-box")
const made = await far.thread_create({ harness: "agy", prompt: "Reply with exactly: pong" })
if (made.kind === "error") throw new Error(`${made.error.code}: ${made.error.next_action}`)
// Arm made.prompt.watch_command as a monitor, then read the answer once it fires:
const read = await harness.thread_read({ thread: `build-box/${made.thread.thread}`, wait_ms: 120_000 })
await harness.thread_close({ thread: `build-box/${made.thread.thread}` })
```

## Documentation

| File | For |
|---|---|
| [`SKILL.md`](SKILL.md) | What an agent reads: when to delegate and how |
| [`references/fleet.md`](references/fleet.md) | The fleet view: every thread on every machine, who started it, the read-only HTTP API |
| [`references/fap.md`](references/fap.md) | The interface: the calls, being woken, attaching an agent with a spec file |
| [`references/attach-a-harness.md`](references/attach-a-harness.md) | Attaching an agent with a TypeScript driver, built on a working example |

## Verify

```sh
cd scripts
bun install
bun run verify     # type check, oxlint (type-aware), format check, tests
```

The tests run the real SDK and runner against stand-in binaries under `scripts/tests/support/`,
which replay recorded wire, so they need no account, no network and no other machine.

## License

MIT. The lint plugin under `scripts/lint/oxlint-plugin` is MIT licensed by T3 Tools Inc.; its
license file is kept beside it.
