# Attaching a harness with a TypeScript driver

Try a spec file first. Section 4 of [`fap.md`](fap.md) attaches an agent with one `<id>.json` file and no code: path (a) for an agent that speaks the FAP wire on its stdin and stdout, path (b) for an agent that only has a terminal UI, run through herdr-core, path (c) for an agent that speaks the Agent Client Protocol. This file is path (d), a TypeScript driver.

The decision rule between a spec file and a driver:

- Use a spec file when the agent speaks FAP, or when it is a terminal UI that herdr-core reports a status for. The generic FAP driver then claims every preset and reasoning level, prompted structured output, a free model name and `native` handover, and the spec says only `steer`, `resume` and `usage`.
- Write a driver when the agent has a machine-readable wire of its own that is not FAP (JSON lines from a print mode, an RPC mode on stdin), or when the caller must be able to rely on something a spec cannot state: a native schema flag, a listed model set, presets or reasoning levels the agent maps to flags of its own, a handover that is not `native`, a session kept in a file, or a check of the create parameters.

The rest of this file builds one driver end to end. Its code is `scripts/examples/driver-example.ts`, a complete external driver for the print wire of the echo stand-in (`scripts/tests/support/fake-echo.ts`). `scripts/tests/external-driver.test.ts` loads it, runs the conformance kit on it and creates a thread with it, and every code block below is copied from one of those three files.

## 1. Choose the factory

The kit handed to a driver file has two factories. The rule is how many turns one harness process serves.

- `kit.printDriver(spec)`: the harness runs one turn per process and exits. The core starts it with the message on stdin, folds each stdout line with `reduce`, and asks `outcome` for the result once the process has ended. agy, Claude Code (`claude -p`) and Codex (`codex exec --json`) are print drivers.
- `kit.rpcDriver(spec)`: the harness stays up for the runner's lifetime and takes prompts as frames on stdin. The spec adds `ready`, `prompt`, `abort`, `settled` and `finish`, and optionally `steer`. omp (`--mode rpc`) and `omo-compatible` are rpc drivers, and so is the generic FAP driver.

Pick rpc only when the harness has such a mode, and always when a caller must be able to steer a running turn: a print harness cannot take a message mid-turn, so a print driver claims `steer: false`. Everything else being equal, a print driver is smaller and has fewer ways to fail.

## 2. Record the real wire first

Run the harness by hand once for each behavior the driver must handle: a first turn, a resumed turn, a failing turn, a turn with a JSON schema. Save its stdout to `scripts/tests/fixtures/wire/<id>-<case>.ndjson`, with the message you sent as a first line `{"__sent": ...}`. Replace session ids with a fixed UUID and paths with `/work`; `scripts/tests/fixtures.test.ts` refuses a fixture that names a person, a machine or a home folder. Write `reduce` from these lines, not from the harness's documentation: the recorded frames are what the driver will actually read.

## 3. Write the fake to the kit protocol

The conformance kit judges a driver only from what a stand-in binary recorded and what the SDK returned, so the fake follows `scripts/src/conformance/protocol.ts`: it records its launch (argv and the names of its environment), records the input it reads, and honors the modes the kit sets in `HARNESS_KIT_MODE` (`fail`, `hold`, `two_json`, `bad_json`, and for an rpc harness `ignore_steer` and `hold_reply`). A real fake replays the recorded wire, as `scripts/tests/support/fake-agy.ts` does. The launch fact may come before or after the first prompt's stdin fact; the kit matches the two by process. The echo stand-in records its launch (and, for a driver with surfaces, the surface it was launched for; a launch that names none ran the driver's legacy surface) and fails on purpose like this:

```ts
recordLaunch(env, process.argv.slice(2), env["ECHO_SURFACE"]);
if (modes.has("fail")) {
  process.stderr.write(FAIL_TEXT);
  process.exit(3);
}
```

and answers a print turn like this:

```ts
if (mode === "print") {
  const prompt = await Bun.stdin.text();
  recordFact(env, { kind: "stdin", text: prompt });
  emit({ type: "session", id: session });
  await holdTurn(env, new Promise<void>(() => undefined));
  emit({ type: "text", text: answer(prompt) });
  emit({ type: "done", usage: KIT_USAGE });
```

## 4. Write the driver

A driver file has one named export, `driver`, a function of the kit. It imports nothing: the types it needs are declared in the file, as a subset of `scripts/src/driver-kit/contract.ts` and `specs.ts`. That keeps the file self-contained wherever it is copied, and the sha256 the registry pins covers all of its code.

```ts
export const driver = <Made>(kit: {
  readonly printDriver: <State>(spec: PrintSpec<State>) => Made;
}): Made => kit.printDriver(spec);
```

`command` returns the arguments after the binary (the core puts the located binary in front), the environment to add, and the text for stdin. The message goes on stdin, never on the argv, where any process on the machine could read it. The session ref goes back to the harness on the next launch, and the context rule of an `index` handover goes in at every launch, because a resumed session does not carry it:

```ts
const spec: PrintSpec<Echo> = {
  id: "example",
  contract_version: 1,
  label: "Example (echo print wire)",
  capabilities,
  default_model: "echo-1",
  // The harness must never see the caller's token for some other service.
  scrub_env: ["EXAMPLE_TOKEN"],
  locate: (host) => host.which("echo-harness"),
  init: () => ({ text: "", done: false }),
  ended: (state) => state.done,
  command: (thread, turn, ref) => ({
    argv: [
      "print",
      "--model",
      thread.model,
      ...(thread.reasoning === undefined ? [] : ["--reasoning", thread.reasoning]),
      ...(thread.context === undefined ? [] : ["--context", thread.context]),
      ...(ref === undefined ? [] : ["--resume", ref.id]),
      ...thread.extra_args,
    ],
    env: {},
    stdin: turn.message,
  }),
```

`reduce` folds one frame into the turn's state and returns the events the caller sees. `session` reads the ref from that state; the core stores it the moment it appears, so a turn cut short still resumes:

```ts
const reduce = (state: Echo, frame: Frame): readonly [Echo, readonly HarnessEvent[]] => {
  switch (frame["type"]) {
    case "session":
      return [{ ...state, session: { id: textOf(frame, "id") } }, []];
    case "text": {
      const text = textOf(frame, "text");
      return [{ ...state, text: state.text + text }, [{ type: "text", text }]];
    }
    case "done": {
      const usage = usageOf(frame["usage"]);
      if (usage === undefined) return [{ ...state, done: true }, []];
      return [{ ...state, done: true, usage }, [{ type: "usage", usage }]];
    }
    default:
      return [state, []];
  }
};
```

`outcome` turns the folded state, the exit code and stderr into the result. A failure carries the harness's own text:

```ts
  outcome: (state, exit_code, signal, stderr) =>
    exit_code === 0 && state.done
      ? {
          status: "success",
          response: state.text,
          exit_code,
          ...(state.usage === undefined ? {} : { usage: state.usage }),
        }
      : {
          status: "error",
          response: state.text,
          error: stderr.trim() === "" ? `exit ${exit_code ?? signal}` : stderr.trim(),
          ...(exit_code === null ? {} : { exit_code }),
        },
};
```

## 5. Fill the capability object honestly

The capability object is what `harnesses()` shows a caller, and every call checks it: a preset, a reasoning level or steer the driver does not claim is refused `unsupported` with what is supported. A claim the harness cannot keep turns into a broken thread instead of a clear refusal.

| Field | What it promises the caller |
|---|---|
| `steer` | `thread_send` with `delivery: "steer"` reaches the running turn. Only an rpc harness can keep it. |
| `resume` | The next turn continues the same conversation, because the driver hands the session ref back. |
| `fork` | `thread_create({ fork_from })` copies a thread's conversation. Claim it only with a `fork` function on the surface (section 5.1); a plain driver keeps it `false`. |
| `structured_output` | `native`: the harness enforces a JSON schema itself. `prompted`: the core appends the schema to the message and parses the last JSON block of the answer. |
| `usage` | What the result's usage holds: `tokens`, `tokens+cost` or `none`. |
| `presets` | Only presets the harness can run without a human. A request it raises is answered by the one approval table (`driver-kit/approvals.ts`, `decide(preset, kind)` for kind `command`, `file_change`, `permission`, `question` or `other`, reported as a notice); a preset whose requests no path of the driver can answer would hang the turn. |
| `reasoning` | The levels the driver maps to the harness's own setting; any other level is refused. |
| `handover` | How the parent's skills and memory reach the child: `native` (the harness has its own), `skill-dir` (a folder of pointer skills), `index` (a context rule passed on every launch). |
| `models` | `listed`: the driver has a `models` function and only those ids run. `free`: any name is passed through unchecked. |
| `placement` | `local`: the harness runs as a process on the thread's machine. `relay`: the turns go through the account relay. |
| `strict_schema` | Optional. `true` only when the harness enforces the schema as strict structured output (an object root without `anyOf`, every object closed with `additionalProperties: false`, every property required, none of `allOf`, `not`, `dependentRequired`, `dependentSchemas`, `if`, `then`, `else`); the core then refuses any other schema at create and send. |
| `tool_calls_unreported` | Optional. `true` only when the harness never emits `tool_start` or `tool_end`; its turns then carry no `failures` instead of a count of zero. A driver that can tell a shell call's exit code sets `exit_code` on `tool_end`, so a grep-style "no match" is not counted as a failure. |
| `message_on_argv` | Set to `true` only when the harness has no stdin form and the message travels on its argv, visible in the process list. |
| `account` | Optional. `true` only with an `account` function on the surface: `harnesses({ account: true })` reads the sign-in from it without a turn. |
| `live_reconfigure` | Optional. `true` when the runner applies a changed model and reasoning level to the conversation it holds at the next turn, without a new process or session. |
| `content` | Optional. The content block types the harness takes beyond `text` and `resource_link`, such as `["image"]`; `other` takes an extension block, one whose `type` begins with `_`, whole. A turn sent as blocks carries them in `turn.content` (and a steer in `offer.content`), while `turn.message` holds their text and links for a harness that reads only text. A send with a type the surface does not list is refused before it is queued. |

Two fields beside the capabilities matter as much: `default_model`, used when a create names no model, and `scrub_env`, the names the core drops from the child's environment. The example's capabilities, each with the reason it holds for the echo stand-in:

```ts
const capabilities: Capabilities = {
  steer: false, // a print harness takes no message while a turn runs
  resume: true, // `--resume <id>` continues the session the first turn opened
  fork: false,
  structured_output: "prompted", // no schema flag: the core asks for JSON and parses the answer
  usage: "tokens",
  presets: ["full-access", "auto", "accept-edits", "read-only"], // it never asks for approval
  reasoning: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  handover: "index", // the context rule goes in by `--context` at every launch
  models: "free", // any model name is passed through; nothing lists them
  placement: "local",
};
```

### 5.1 Several surfaces

A driver may list several ways of running its harness in `surfaces`, richest first. Each surface has its own `id` (unique in the driver), `label`, `capabilities`, `locate` and `open`, and may add `usable` (a check that costs no turn, answering `{ ok: false, reason, next_action? }`), `models`, `account`, `fork`, `prepare`, `interrupt_idle`, `close_thread`, `reconfigure` and `shared_server: true` (it attaches to a server other clients share). `account` and `fork` come exactly with their capability, or the registry rejects the file and says which. `ownSurface(driver, id)` in `driver-kit/surfaces.ts` makes a surface from the driver's own fields, and a thread created before surfaces runs on that one. A driver without `surfaces` is one surface named `default`, so every existing driver file loads unchanged.

`thread_create` takes the first surface that is located, usable and offers what the call needs, and the thread keeps it for good. A built-in `terminal` surface (`driver-kit/terminal-surface.ts`) runs a CLI in a herdr-core terminal and offers only `full-access`, because the bridge cannot answer a dialog.

## 6. Run the kit

From `scripts/`, run `bun conformance.ts --driver <your driver>.ts --binary <your fake>`. It runs fifteen clauses (C01-FIRST to C15-ENV) through the real SDK and runner, prints one line per clause with `pass`, `fail` or `not_claimed`, and exits 1 on any `fail`. The test runs exactly this command on the example:

```ts
    const child = Bun.spawn([bun, "conformance.ts", "--driver", EXAMPLE, "--binary", FAKE], {
      cwd: SCRIPTS,
      env: testEnv(rig),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
```

A print driver leaves C07-STEER, C08-LATE and C11-READY `not_claimed`, because those clauses judge steering and a ready signal that only a long-lived harness has. Any `fail` names the clause and the condition that broke; fix the driver or the fake until none is left.

For a driver with surfaces, add `--surface <id>`: every clause judges that surface, and five more follow. C16-PIN (the thread keeps its surface across two runners; a feature it lacks is refused), C17-APPROVE (in mode `approve` the fake raises one request of each kind and records each answer as an `approval` fact; each must match the table under every offered preset, with its notice), C18-FORK, C19-ACCOUNT (answered with no thread written) and C20-RECONF (one runner holds the conversation while the model and level change; a restart that resumes fails it). A clause whose capability the surface does not claim checks the feature is refused and answers `not_claimed`, never `pass`. A surface that attaches to a server takes `--server '<argv>' --server-ready <path> [--server-env KEY=VALUE]`: each bench starts that server (`{home}` names a folder of its own) and stops it after.

## 7. Install it, or contribute it

To use the driver on one machine, put the file in `~/.config/fap-drivers/drivers/`, or in a folder named by `FAP_DRIVERS_PATH` (an absolute path). The registry imports every `.ts` file there, so keep only driver files in it. `harnesses()` then lists the driver with `origin: "external"`; a file that fails to load is listed under `rejected` with its path and the reason, and an id that is already taken stays with the first driver that took it, built-ins first. `driver` finds its binary through `locate` on that machine, or the caller names one with `bins`. The test's client does both, pointing the folder at the examples and the binary at the stand-in:

```ts
  connect({
    env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers },
    home: rig.base,
    bins: { example: FAKE },
  });
```

A thread on it is created and read like any other:

```ts
  const made = ok(await client.thread_create({ harness: "example", prompt: "hello" }));
  const read = ok(await client.thread_read({ thread: made.thread.thread, wait_ms: WAIT_MS }));
  expect(read.turn).toMatchObject({ status: "success", response: "echo: hello" });
```

A thread records the driver file's real path and sha256. When the file changes, the next turn sent to an existing thread is refused with `driver_changed`: restore the file or create a new thread. `thread_close` still closes such a thread; the driver's `close_thread` hook is skipped and the answer carries a `warning` saying so. To use the driver on another machine, install the file in that machine's drivers folder; `fap.device(name).harnesses()` answers from that machine's registry.

To contribute the driver to this skill, move it to `scripts/src/drivers/<id>.ts` (a built-in may import the contract types from `scripts/src/driver-kit/`), add the fake under `scripts/tests/support/`, the recorded wire under `scripts/tests/fixtures/wire/`, and a test that runs `runConformance` on it against the fake and expects no `fail`, as `scripts/tests/agy.test.ts` does.

## 8. What is not built

These attachments do not exist yet. Each note says what it would need from the contract.

- **A terminal screen shim without herdr-core.** Path (b) relies on herdr-core for the terminal that outlives each runner and for the working or idle status that ends a turn. A shim of its own would be an rpc driver whose child owns a pseudo-terminal, with `settled` derived from a status it would have to detect on its own and the answer cut from the screen as `scripts/src/bridges/screen.ts` does. The contract has what it needs; the missing piece is a reliable turn-end signal.
- **The Claude Agent SDK and the Codex app server** arrive as surfaces of the built-in `claude` and `codex` drivers, ahead of `print` and `exec` (issue sisyphuslabs/omo-harness-skill#28).
