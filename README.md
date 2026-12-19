# fap-drivers

`fap-drivers` is the reference host and agent skill for the [For Agent Protocol (FAP)](https://github.com/sisyphuslabs/fap). One thread API runs coding agents locally or across a fleet and wakes the caller when each turn ends.

It ships built-in drivers for Antigravity (`agy`, `agy-acp`), Claude Code (`claude`, `claude-acp`), Codex (`codex`), [Vercel Labs fx](https://github.com/vercel-labs/fx) (`fx`), oh-my-pi (`omp`), omo (`omo`, `omo-compatible`), OpenCode (`opencode`), and T3 Code (`t3code`), and loads any external FAP or ACP agent from a spec file or TypeScript module. Every call (`thread_create`, `thread_send`, `thread_read`, `thread_interrupt`, `thread_close`, `thread_list`, `harnesses`, `fleet`) answers `{ kind: "ok", ... }` or `{ kind: "error", error: { code, message, next_action?, details? } }` and never throws when the caller can act on `next_action`.

## Built-in drivers

| Driver | Target agent | Transport modes (`surface`, tried in order) | Steer | Structured output |
|---|---|---|---|---|
| `agy` | Antigravity CLI (default `gemini-4-neon-high`) | `default` | no | native |
| `agy-acp` | Antigravity CLI over ACP (`agy acp`) | `acp-v1` | no | prompted |
| `claude` | Claude Code (default `opus`) | `sdk` (Agent SDK), `print`, `terminal` | `sdk` | native |
| `claude-acp` | Claude Code over ACP (`claude-agent-acp`) | `acp-v1`, `acp-v2` | no | prompted |
| `codex` | OpenAI Codex CLI (default `gpt-6-astra`) | `app-server`, `app-server-own`, `exec`, `terminal` | app-server | native |
| `fx` | Vercel Labs fx (`fx ask --stream-events`) | `default` | no | prompted |
| `omp` | oh-my-pi (`provider/model`) | `default` | yes | prompted |
| `omo` | omo session on any device of the account | `default` | yes | prompted |
| `omo-compatible` | Local omo, senpi, or pi process over RPC | `default` | yes | prompted |
| `opencode` | OpenCode over ACP (`opencode acp`) | `acp-v1` | no | prompted |
| `t3code` | T3 Code thread on any provider T3 runs | `mcp` | yes | native |

For a person watching a herdr-core terminal, `agy`, `claude` and `codex` also offer [`terminal-interactive`](references/harnesses.md#interactive-terminal). Only an explicit selection starts it. The CLI keeps its own permission settings and the person handles prompts in the terminal.

Run `harnesses()` on any machine to see which drivers and modes are available there, what binary each uses, and why any unavailable mode failed to probe. Pass `{ account: true }` to inspect sign-in state without spending a turn.

## Install

Requirements: [Bun](https://bun.com) 1.5.0 or newer, macOS or Linux, and at least one supported agent installed and signed in. Nothing builds at install time because Bun runs the TypeScript sources directly with no runtime dependencies.

```sh
gh repo clone sisyphuslabs/fap-drivers ~/.fap-drivers-skill-src
mkdir -p ~/.agents/skills
ln -sfn ~/.fap-drivers-skill-src ~/.agents/skills/fap-drivers
```

If you also use Claude Code, link `~/.claude/skills/fap-drivers` to `~/.fap-drivers-skill-src`.

To install or update the skill on another machine, call `fap.device("build-box").install()`. When that machine's git can't reach GitHub, the caller cuts a git bundle from its own checkout, checks it with `git bundle verify` on arrival, and checks out that exact commit.

## Quick start

From Bun TypeScript or an eval cell:

```ts
const { connect, brief, REPORT_SCHEMA, parseReport } = await import(
  `${process.env.HOME}/.agents/skills/fap-drivers/scripts/sdk.ts`
);
const fap = connect();

const made = await fap.thread_create({
  harness: "codex",
  name: "csv-parser",
  cwd: "/abs/path/to/repo",
  json_schema: REPORT_SCHEMA,
  prompt: brief({
    goal: "Implement parseCsv in src/csv.ts so src/csv.test.ts passes.",
    context: "Bun 1.5.0, TypeScript strict, no runtime dependencies.",
    contract: "export function parseCsv(text: string): string[][]",
    files: { edit: ["src/csv.ts"], read: ["src/csv.test.ts"] },
    verify: ["bun test src/csv.test.ts"],
    done: ["Every test in src/csv.test.ts passes"],
  }),
});
if (made.kind === "error") throw new Error(`${made.error.code}: ${made.error.next_action}`);

const read = await fap.thread_read({ thread: "csv-parser", wait_ms: 120_000 });
const report = parseReport(read.turn.structured_output);
await fap.thread_close({ thread: "csv-parser" });
```

Four interfaces expose the exact same operation catalog:

| Interface | Entry point |
|---|---|
| TypeScript SDK | `scripts/sdk.ts` (`connect()`, `brief()`, `REPORT_SCHEMA`, `parseReport()`) |
| CLI | `bun ~/.agents/skills/fap-drivers/scripts/cli.ts thread create\|send\|read\|close\|list`, `harnesses`, `fleet`, `watch --all`, `call <op>` |
| MCP server | `bun ~/.agents/skills/fap-drivers/scripts/cli.ts mcp` |
| ACP agent | `bun ~/.agents/skills/fap-drivers/scripts/cli.ts acp --harness <id> [--device <name>]` |

### Live terminal views

A trusted local app can [watch an interactive worker](references/hc.md) through
`scripts/hc.ts`. The client checks the thread's terminal reference against the running
herdr-core, then streams the PTY in observation mode. The existing FAP calls,
permission checks and terminal runner keep their behavior.

To let a thread work in a terminal the user already opened, see
[Borrow an existing terminal](references/borrowed-terminals.md). The app keeps
control of input and returns the terminal to the user without restarting it.

## Pairing with `omo-skills`

`fap-drivers` hands omo's skill catalog and memory index to non-omo children automatically, and it pairs with [`code-yeongyu/omo-skills`](https://github.com/code-yeongyu/omo-skills) so non-omo agents read live skills and standing memory blocks from the installed omo.

If the caller isn't `omo`, run `omo-skills memory` and `omo-skills list` before drafting the child's contract. When starting a child on a non-omo harness with shell access (`claude`, `codex`, `agy`, `agy-acp`, `fx`, `omp`, `t3code`, `claude-acp`, `opencode`), pass `skills: ["omo-skills", ...]` so turn one runs the `omo-skills` startup protocol. Skip `omo-skills` for `omo` and `omo-compatible` (they already run inside omo).

## Multi-machine links and access ceilings

The client starts from a machine. `fap.here` targets the local host, `fap.device(name)` reaches a remote machine over `herdr-core`, SSH (`FAP_DRIVERS_TRANSPORT=ssh`), or a pipe configured in `~/.config/fap-drivers/links.json`, and `fap.fleet()` returns the live thread tree across every reachable machine.

To cap what a machine accepts, write `~/.config/fap-drivers/access.json` there:

```json
{ "access": "operate", "preset_ceiling": "auto" }
```

`access` limits calls to `read`, `operate` (threads without `install`), or `full`. `preset_ceiling` caps threads at `read-only`, `accept-edits`, `auto`, or `full-access`. Below `full-access`, `extra_args`, `checks`, and steering environment variables (`FAP_*`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, model overrides) are refused with `scope_denied`. An unreadable or invalid config fails closed to `read` and `read-only` until fixed.

Runtime state and configuration stay in `~/.local/state/fap-drivers` and `~/.config/fap-drivers` (overridable via `FAP_DRIVERS_STATE`, `FAP_DRIVERS_PATH`, and `FAP_DRIVERS_ACCESS_CONFIG`), so existing threads, driver specs, and installed SDK packages keep working across the rename from `omo-harness`.

## Adding your own driver

Drop a FAP or ACP spec file (`<id>.json`) or a TypeScript driver (`<id>.ts`) into `~/.config/fap-drivers/drivers/` (or a folder listed in `FAP_DRIVERS_PATH`). It shows up in `harnesses()` with `origin: "external"`, and any load error shows up under `rejected` with the offending field.

Run the built-in conformance suite against any custom driver:

```sh
bun ~/.agents/skills/fap-drivers/scripts/conformance.ts --driver my-agent.json --binary my-stand-in.ts
```

## Documentation

| File | Covers |
|---|---|
| [`SKILL.md`](SKILL.md) | Agent instructions for delegating, waking on turn end, checking results, and pairing with `omo-skills` |
| [`references/sdk.md`](references/sdk.md) | Every op, parameter, result shape, error code, environment variable, and limit |
| [`references/harnesses.md`](references/harnesses.md) | Per-driver modes, capabilities, sign-in checks, and measured traps |
| [`references/fap.md`](references/fap.md) | The For Agent Protocol wire, spec files, and attaching a new agent |
| [`references/attach-a-harness.md`](references/attach-a-harness.md) | Writing a TypeScript driver with a working example |
| [`references/link.md`](references/link.md) | Remote machine transport, `links.json`, pipe framing, and host identity |
| [`references/fleet.md`](references/fleet.md) | Fleet-wide thread view, origins, event stream, and read-only HTTP API |
| [`references/monitors.md`](references/monitors.md) | `watch_command`, `watch --all`, and event stream formats |
| [`references/prompting.md`](references/prompting.md) | Writing contracts with `brief()`, correcting failed turns, and per-driver notes |

## Checks

```sh
cd scripts
bun install
bun run verify
```

`bun run verify` runs TypeScript type checking, type-aware linting, format checks, and the full test suite against recorded stand-in binaries under `scripts/tests/support/`, so it needs no live accounts, no network access, and no second machine. Lint runs both `bun lint` and `oxlint` because Bun 1.5.0 does not enforce all the same rules, including `typescript/no-unsafe-enum-assignment`.

## License

MIT. The lint plugin under `scripts/lint/oxlint-plugin` is MIT licensed by T3 Tools Inc.; its license file stays beside it.
