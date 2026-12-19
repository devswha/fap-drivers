# The Link

A call to another machine rides one long-lived pipe to it where ssh, a command configured for it or a provider passed to `connect()` can hold one, and one remote command per call over herdr-core otherwise. It answers the same either way, and a call that fails says whether it can have run. Every call of a client crosses a Link, a call on this machine included, except two streams section 1 names; the code is under `scripts/src/link/`.

Contents:
1. What a Link is
2. The routes
3. How a route is chosen
4. Reaching a machine without herdr-core
5. A pipe handed to `connect({ pipes })`
6. When a call fails
7. The host id and the link record
8. The frames
9. The conformance kit
10. Removing the older-skill fallback
11. What is not built

## 1. What a Link is

A Link is four functions (`scripts/src/link/link.ts`):

```ts
type Link = {
  hello(): Promise<Hello | { legacy: true }>
  call(op: string, params: Json, limits?: { signal?: AbortSignal }): Promise<Result<Json>>
  subscribe(params: { thread: string, from_seq?, from_turn?, replay?, until_idle?, vocabulary?, signal? }): AsyncIterable<Delivered>
  close(): Promise<void>
}
```

A caller never holds one: `connect()` and `device(name)` pick the Link for each call. `linkTo(settings, device)` answers the local link for `local` and the link to another machine for any other name. The local link (`link/local.ts`) looks the op up in the registry (`scripts/src/ops/`) and runs it in this process; an op whose thread or machine is elsewhere then calls that machine's link. `hello` answers what `references/sdk.md` section 5 shows. `subscribe` yields `{ kind: "cursor", seq }` first, the `seq` the events after it start after, then the thread's events.

`close()` ends what a link holds, and it answers the same on every route afterwards: a call gets `device_unavailable` with reason `link_closed` and phase `not_reached`, and its `hello` and a subscription asked for after it refuse with that refusal. Nothing more is sent or started. A subscription handed out before `close()` ends. A client made with `connect()` has `close()` as well, which stops what that client started and lets its caller's route choices go, leaving another client of the caller what it holds (section 3).

Two methods of a client do not cross the local link. `fleet_events` is a stream the Link has no frame for: it reads this machine's rows in this process, and each device's through that device's link (`fleet_local`). `watch_all` follows this machine's threads from their files, and each device thread through its device's link.

With `FAP_DRIVERS_LINK_STRICT=1` the local link passes every parameter and result through `JSON.stringify` and `JSON.parse`, so a call on this machine sees its parameters and its answer as a call to another machine would. This machine's part of `fleet_events` and `watch_all` does not cross the local link, so the variable does not reach it.

## 2. The routes

| Route | Reaches | What carries a call | Code |
|---|---|---|---|
| local | this machine | a function call in this process | `link/local.ts` |
| per-call (`exec`) | another machine over herdr-core (`hc`) or ssh | one remote command per call: that machine's `cli.ts call`, `call-forwarded` or `forward`, with the JSON on stdin and the answer on stdout. A stream is a chain of short `cli.ts stream poll` reads over herdr-core, one live `cli.ts stream events` over ssh | `link/exec.ts`, `device/subscription.ts` |
| pipe | another machine over ssh, a command in `links.json`, or a provider passed to `connect({ pipes })` | one long-lived pipe per caller and machine to `cli.ts link serve` there, shared by every call and subscription of that caller, one JSON-RPC frame per line (section 8) | `link/stdio.ts`, `link/line.ts`, `link/serve.ts` |

herdr-core hands back a command's output only once the command has exited, so it cannot hold a pipe, and a machine reached only through herdr-core stays on the per-call route.

An answer reads the same on every route. A path names a file on the machine that holds it and arrives as `remote_result_path`, `remote_events_path` or `remote_receipt_path`. A receipt's `watch_command` is a command for the caller's machine (`references/monitors.md`). Clause L22 of the kit (section 9) runs one sequence of calls on all three routes and compares the answers.

## 3. How a route is chosen

The route to a machine is chosen per caller before its first call there, and every later call and subscription of that caller rides it for ten minutes, as long as a link record is trusted (section 7). The call after that chooses again; the pipe the old choice held takes no new request and ends once what rides it is done (`link/select.ts`). The choice is held in the caller's process; the link record's `route` says what it chose once the machine has answered (section 7). A caller is its state folder, its home, its environment and the pipes it passed to `connect()`. Two clients that agree on all four share one route and one pipe to each machine; each call still carries its own client's facts. A client's `close()` stops what that client started, its calls under way and its subscriptions, on every route, and nothing of another client: it lets its caller's choices go, and each pipe they held takes no new request and ends once nothing rides it, so another client's subscription and call under way go on (`link/scope.ts`). A closed client is not refused: its next call opens a fresh pipe, and only a call on a link that was itself closed answers `link_closed` (section 6). `close()` on the link a choice handed out (`link/selected.ts`) ends its caller's pipe to that machine at once; a subscription another link of the caller held on it ends with `link_closed`, never as if it were done. Either way the next call chooses again. The order:

1. `FAP_DRIVERS_LINK=exec`: the per-call route.
2. Each provider passed to `connect({ pipes })`, in order. One that answers nothing for the machine passes the choice to the next.
3. The command configured for the machine in `~/.config/fap-drivers/links.json` (section 4).
4. ssh, when ssh is the transport: `FAP_DRIVERS_TRANSPORT=ssh` is set, or `hc` is not on `PATH` and `ssh` is.
5. Otherwise the per-call route over herdr-core. With `FAP_DRIVERS_LINK=pipe` the call is refused instead: `unsupported`, reason `no_pipe`.

A pipe is chosen by opening it and asking `hello`; a valid answer selects it. A skill from before the pipe route has no `link serve`: it prints its usage on stderr, after any warning ssh prints there first, writes nothing on stdout and exits with code 2. That one answer falls back. The caller records `old_skill` for the machine and serves it on the per-call route, and for ten minutes it does not try that pipe again. When `FAP_DRIVERS_LINK=pipe` is set, or this machine has neither `hc` nor `ssh` to run a command there, the answer is a refusal instead, and nothing is recorded: `unsupported`, reason `link_serve_missing`, `next_action: device("<name>").install()`.

Any other failure to open the pipe fails the call, and no other route is tried. The fallback happens only before a call frame is written: a pipe that fails after that is answered by the failure classes of section 6 and is never replayed on the per-call route. A choice that failed is made again at the next call. Nothing is installed, updated or relinked on a machine while its route is chosen.

| `FAP_DRIVERS_LINK` | Effect |
|---|---|
| unset | The order above |
| `exec` | Every call to another machine takes the per-call route, even where a pipe could be held |
| `pipe` | A pipe or a refusal: `no_pipe` when none can be held, `link_serve_missing` for a skill without `link serve` |

`FAP_DRIVERS_LINK` is read from the client's environment, `process.env` or what `connect({ env })` was given.

## 4. Reaching a machine without herdr-core

A machine needs no herdr-core when something can hold a two-way pipe to it. Each of these puts every call on one pipe to `cli.ts link serve` on that machine:

- ssh. Set `FAP_DRIVERS_TRANSPORT=ssh`, or have `ssh` and no `hc` on `PATH`. The caller runs `ssh -o BatchMode=yes -o ConnectTimeout=10 <device>` with the remote command `PATH="$PATH:$HOME/.bun/bin:$HOME/.local/bin"; exec bun "$HOME/.agents/skills/fap-drivers/scripts/cli.ts" link serve` under `sh -c`, as every per-call command runs, so a login shell that is not POSIX (fish, csh) reads it the same (`link/providers.ts`). The device name is the ssh host, so an alias from `~/.ssh/config` works; the login may not ask for a password; the machine needs bun, and this skill at `~/.agents/skills/fap-drivers`, which `device(name).install()` clones and links there. Under ssh, `devices()` lists only `local` and the relay's devices, and any host ssh can log in to works with `device(name)`.
- A command in `links.json`, for a machine ssh does not reach as it is: another port, a jump host, a container.
- A provider passed to `connect({ pipes })` (section 5), for a route this skill does not ship.

`~/.config/fap-drivers/links.json`, under the `home` the client was made with, names a pipe command per machine:

```json
{
  "build-box": { "pipe": ["ssh", "-p", "2222", "build-box", "$HOME/.bun/bin/bun $HOME/.agents/skills/fap-drivers/scripts/cli.ts link serve"] },
  "lab": { "pipe": ["docker", "exec", "-i", "lab", "bun", "/opt/fap-drivers/scripts/cli.ts", "link", "serve"] }
}
```

- `pipe` is the command's words, run with no shell around them. The first word is looked up on the caller's `PATH`; a program that is not there answers `unsupported`, reason `program_missing`.
- The command has to reach the machine and start `cli.ts link serve` there, with its stdin and stdout as the pipe. It leads its own process group, and closing the pipe sends that group `SIGTERM`.
- A file that is not a JSON object, or a `pipe` that is not a list of words, answers `unsupported`, reason `links_invalid`, naming the file.
- An entry wins over the transport, herdr-core included, and a configured command counts as private (section 5).

`device(name).install()` takes the same route (`device/install-pipe.ts`). Over a pipe from `links.json` or `connect({ pipes })` it asks the skill there to install itself; when that machine's git cannot reach GitHub, the caller sends a git bundle of its own checkout in the next install call on the same pipe, then ends the pipe so the next call reaches the new skill. Such a pipe starts the skill there, so the first install over it is made by hand: clone the skill to `~/.fap-drivers-skill-src` and link `~/.agents/skills/fap-drivers` to it. A machine on ssh or herdr-core is installed with one command over that reach, which needs no skill there yet.

## 5. A pipe handed to `connect({ pipes })`

`connect({ pipes })` takes routes the caller brings, for example a relay client kept outside this repository. `sdk.ts` exports `PipeProvider` and `Pipe` as types:

```ts
type PipeProvider = {
  name: string
  private: boolean
  open(device: string): Promise<Pipe | undefined>
}

type Pipe = {
  write(line: string): Promise<void>   // resolves once the whole line is written
  lines: AsyncIterable<string>         // each complete line from the far end, without its newline
  close(): Promise<void>
  ended: Promise<Exit | undefined>     // settles once the pipe has ended
  hold?(busy: boolean): void           // told whether a call or a subscription waits on the pipe
}
```

For each machine the handed providers are asked first, in order, ahead of `links.json` and ssh. `open` answers `undefined` for a machine the provider does not serve: while the route is chosen that passes the choice on, and on a later open it fails the call with `device_unavailable`, reason `not_served`, before a byte is written.

`private: true` says the pipe reaches that machine alone. A client made with `connect({ env })` hands its values to the far end inside the call frames, so it refuses a pipe that is not private before opening it: `unsupported`, reason `env_not_private`.

The far end must speak the frames of section 8. Run `cli.ts link serve` there, or call `host.serve_link()` in a process whose stdin and stdout are the pipe.

A caller needs neither `hc` nor `ssh`, and no `FAP_DRIVERS_TRANSPORT`, when a passed provider or a command in `links.json` reaches the machine: every thread call to it, `device(name).thread_create` included, rides that pipe. The pointer a device create writes (`<state_dir>/remotes/<id>.json`) and the `origin` it hands that machine name a transport, in `reach` and `via`, and never the route. Both take the caller's transport (`FAP_DRIVERS_TRANSPORT`, else `hc` when it is on `PATH`, else `ssh` when it is), and `ssh` on a caller that has neither, since of the two only ssh holds a pipe. Nothing routes by them, because the route is chosen per caller and machine (section 3). They stay `hc` or `ssh` because an older skill reading the same state folder takes any other `reach` for a corrupt pointer, and a machine takes any other `via` for a bad origin and refuses the create.

`scripts/tests/link-provider.test.ts` hands in a provider with no process behind it, an in-memory pipe pair whose far end is a link server on a second state folder. The kit of section 9 passes over it; section 9 says how its pipes are opened. A thread is created, sent to, followed and closed through `connect()` with neither `hc` nor `ssh` on `PATH` and no transport named, and the skill at `d01c0c8881cd`, reading the same state folder, lists that thread.

## 6. When a call fails

A call to another machine that fails says how far it got, on either route, because that decides whether it may be sent again (`link/outcome.ts`). Both phases answer `device_unavailable` with `details.link: { phase, route }`, `route` being `pipe` or `exec`:

- `not_reached`: the call cannot have run. On the pipe route its request line was never fully written: the pipe could not open, `hello` failed, or the pipe ended first. On the per-call route its `hello` brought no answer back, or the reach's own words prove it never started the command: ssh exited 255 with nothing on stdout and its own message from before a session opened (it could not connect or resolve the host, the key was refused, the host key failed), or herdr-core said it does not know the machine.
- `unanswered`: the call was sent and no complete answer came back before the pipe ended, the call's deadline passed or the reach died. The call may have run. On the pipe route a call whose retry class is `read` (the table in `references/sdk.md` section 11) is sent once more on a fresh pipe and that answer returned. A `write` call is never sent again, and the per-call route sends nothing again.

What the reach printed, when it printed anything, is in `details.output`.

A `not_reached` refusal (`device_unavailable`, or `not_found` with reason `device_unknown`) also says when this caller last saw that machine answer: `details.last_seen` is the later of its link record's `checked_at` (section 7) and the machine's `last_ok_at` in `<state_dir>/fleet/machines.json` (`references/fleet.md`), ignoring case and a `.local` suffix in its name, or `null` when neither holds one. The message ends with `<device> was last seen <time>.` or `<device> was never seen by this caller.` A call to a thread this caller holds a pointer for keeps the later of that and the pointer's own `last_seen`.

On the pipe route `hello` waits 30 s, and a call 120 s, or its `wait_ms` plus 5 s when that is longer. A call past its deadline is given up alone when the host has sent anything since the call went out: the pipe is alive and that call is late, so the host is told to drop it (`cancel`). A pipe that carried nothing back for the whole deadline is taken for stalled. It ends at once, every call still on it fails by its phase, and a read's resend goes to a fresh pipe.

A host that sat idle for a minute says goodbye (section 8). It runs nothing more and answers every request it still reads as not dispatched, and the caller sends such a request once more on a fresh pipe, write or read, since it never ran. The caller also sends nothing new on a pipe it has seen idle for a minute: it ends that pipe and opens a fresh one. An op that fails on the host with an error of its own, not a refusal, answers that call alone, with `device_unavailable` and the error in `details.output`, and the pipe goes on serving.

A link that was closed answers every later call with `device_unavailable`, reason `link_closed`, phase `not_reached`, on every route; this machine's link names route `local`. The link route selection hands out refuses a call before it rides any route when the link is closed or the call's signal had already fired: such a refusal names the route that link last rode, or none.

On every route one table decides whether a failed call that changes a thread may be sent again (`scripts/src/device/omo-outcome.ts`). A refusal raised before the call could change anything keeps its own code. Any other becomes `device_unavailable` with `details.reason: "delivery_unknown"` and `details.prior_effect: true`, and the SDK never sends it a second time.

| `details.reason` | Code | What happened | What to do |
|---|---|---|---|
| `delivery_unknown` | `device_unavailable` | A call that changes something was sent and never answered: it may have run | Read the thread (`thread_read`, or `thread_list` for a create) before anything else. A call repeated with the same `idempotency_key` and the same arguments answers the first call's result |
| `hello_failed` | `device_unavailable` | The far end did not answer `hello`: the pipe did not start or its process ended, `hello` passed its deadline, the answer was no hello, or on the per-call route the reach brought no answer back. Nothing was sent | Check the machine with `devices()`, update it with `device(name).install()`, call again |
| `device_unknown` | `not_found` | The call's `hello` met the reach's own word that no machine has that name: herdr-core knows no such machine, or ssh could not resolve that very name to any address. `details.device` names it; nothing was sent | Call a machine `devices()` lists, by the name it lists |
| `link_serve_missing` | `unsupported` | The skill there has no `link serve`, and the per-call route may not serve it (section 3). Nothing was sent | `device(name).install()`, then call again |
| `no_pipe` | `unsupported` | `FAP_DRIVERS_LINK=pipe`, and no pipe can be held to that machine. Nothing was sent | Pass `connect({ pipes })` a provider for it, configure `links.json`, use ssh, or unset `FAP_DRIVERS_LINK` |
| `link_version` | `unsupported` | The far end speaks another link version. Nothing was sent | Update the skill on both machines |
| `links_invalid`, `program_missing` | `unsupported` | `links.json` cannot be read for that machine, or its command's program is not on `PATH`. Nothing was sent | Fix the entry, or install the program |
| `not_served` | `device_unavailable` | A provider passed to `connect({ pipes })` answers nothing for that machine. Nothing was sent | Pass one that serves it |
| `env_not_private` | `unsupported` | A client made with `connect({ env })` met a pipe that is not private. Nothing was sent | Connect without `env` for that machine, or use a private pipe |
| `host_changed` | `device_unavailable` | Another machine answers to that name (section 7). Nothing was sent | Confirm the machine, remove its link record, call again |
| `cursor_unknown` | `device_unavailable` | A subscription's pipe or reach was lost after it was asked for and before its start came back, and it named no start of its own | Subscribe again with `from_seq`, `from_turn` or `replay`; `watch --all` prints a notice and starts it again on the next change |
| `exec_cap` | `device_unavailable` | hc refused to start the command because the device's concurrent exec slots were full; the bounded retry budget ended | Let a slot free, then retry the call. The phase is `not_reached`. |
| `aborted` | `device_unavailable` | The caller's signal, or its client's `close()`, stopped the call. Before the line was written nothing was sent; after it the host was sent `cancel`, and a late reply is dropped | A call that changes a thread and was stopped after its line went out is answered as `delivery_unknown` |
| `link_closed` | `device_unavailable` | The link was closed before the call was sent, or another link of the caller ended the pipe a subscription rode before it could start again. A client's `close()` closes no link of its own: the client's next call chooses its route again (section 3). Nothing was sent | Call, or subscribe from the last `seq`, again through a link that is open; its route is chosen again |

## 7. The host id and the link record

A machine's id in node ids is `FAP_DRIVERS_MACHINE` when that is set, else its whole host name, under the machine-id rule (`deviceKey`, `scripts/src/core/thread-store/origin.ts`): lowercased, without a `.local` suffix, and with every run of characters an address cannot carry made one `-`. A key longer than 63 characters, the most an address carries, keeps its first 54 characters and ends in `-` and the first 8 hex digits of the SHA-256 of the whole key, so two long names that start alike stay two machines. A skill from before that rule cut such a key to its first 63 characters, and that id still names the machine wherever a node id, an address or a fleet row is matched (`references/fleet.md`). A rename or another route can change that id under the machine. The host id does not change: `<state_dir>/host.json` holds `{ "host_id": "<uuid>" }`, made once with an exclusive create, so two processes that start on an empty state folder at the same moment agree on one id (`scripts/src/core/fleet/host-id.ts`). `hello` reports it. Node ids, pointers and lineage never hold it.

A caller keeps what it learned about each machine in `<state_dir>/links/<device>.json` (`link/record.ts`):

| Field | |
|---|---|
| `host_id` | The id the machine reported when the caller first spoke to it. Kept until a person removes the file |
| `ops`, `skill_head` | The calls the skill there answers and its commit, from the last `hello`. For a skill from before the handshake, `skill_head` is the commit its `fleet_local` reported, kept until the next `hello` |
| `legacy` | `true` for a skill from before the handshake, which has no op list |
| `checked_at` | When the last `hello` was answered. On the per-call route a record older than ten minutes costs one `hello` before the next call |
| `route` | The route this caller chose: `{ kind: "pipe" \| "exec", via, reason?: "old_skill", at }`. `via` is the pipe (`ssh`, `command` or a passed provider's name) for a pipe and for the `old_skill` fall back, and the transport (`hc` or `ssh`) for the per-call route. It is written once the machine has answered: a pipe's `hello`, the per-call route's first `hello`, or a choice made while the record is trusted. A machine that never answered has none, and a per-call route already recorded, `old_skill` included, stands until a pipe is chosen |
| `relay` | For a machine the reach reaches under a relay device's name: the relay device ids it named as its own, `{ ids, at }`, asked once over its link and trusted for ten minutes. None, or the device's, makes it that device's machine; only other ids refuse the name as `ambiguous_target` |

A call to an op that the machine's `hello` did not list is refused before anything is sent: `unsupported`, `details: { op, host_revision }`, `next_action: device("<name>").install()`. `host_revision` is the commit the skill there runs, as its `hello` reported it, and `null` when it reported none. A skill from before the handshake has no op list, so its calls are sent, and its own `Unknown call "<op>".` answer is turned into the same refusal, naming the revision that skill's `fleet_local` reports. The record keeps that revision, so the next op such a skill lacks is refused without asking again.

When a `hello` reports a host id other than the recorded one, every call to that name is refused before it is sent, and the record is left as it was:

```ts
{ kind: "error", error: {
  code: "device_unavailable",
  message: "The machine behind <device> changed: it reports a different host id.",
  next_action: "Once you have confirmed that machine, remove <state_dir>/links/<device>.json and call again.",
  details: { device, reason: "host_changed", recorded_host_id, reported_host_id, link? } } }
```

A successful `device(name).install()` keeps only `host_id` in the record, because an install changes what a machine answers, never which machine it is.

## 8. The frames

The pipe route speaks JSON-RPC 2.0, one object per line (`link/frames.ts`). The caller sends requests and two notifications; the host answers every request and sends two notifications of its own, never a request.

| Frame | Sent by | `params` | Answer |
|---|---|---|---|
| `hello` | caller | `{ versions: [1] }` | The `hello` call's answer without `kind` |
| `call` | caller | `{ op, params, env_given?, env?, selector? }` | The call's own answer, `{ kind: "ok", ... }` or `{ kind: "error", error }` |
| `subscribe` | caller | `{ thread, from_seq?, from_turn?, replay?, until_idle?, vocabulary?, all_scope?, selector? }` | `{ sub }`, the request's own id |
| `close` | caller | `{}` | `{}`; the host stops once what is under way has settled |
| `credit` | caller, notification | `{ sub, n }` | |
| `cancel` | caller, notification | `{ id }` of a call or a subscription | |
| `event` | host, notification | `{ sub, event }` | |
| `end` | host, notification | `{ sub, error? }` | |

- Ids are positive integers that increase on a pipe and are never reused; a subscription is known by the id of its request. The host closes the pipe without dispatching it on a line that is no frame, an id that does not increase, a frame before `hello` or a second `hello`.
- `env_given` and `env` travel only with the calls the registry marks, as the per-call route's envelope carries them. `env` holds what a client made with `connect({ env })` hands over; it appears in no argv and no `hello`. `selector` (`exact` or `bare`) says whether a thread is named by its whole id. On the host every call builds its own settings from these values, and nothing writes the server's environment.
- A subscription's first event is `{ kind: "cursor", seq }`. The host sends no more events than the caller granted: the caller opens with 64 and tops the window up when 32 are left, so a consumer that stops reading holds back its own subscription and no other.
- A subscription whose pipe dies is opened again from the `seq` after the last value handed over, so no value comes twice and none is skipped. The first redial goes at once. When the subscription is lost again with no new value in between, each next redial waits twice as long as the one before, from one second, and the loss after five redials in a row ends it with that loss's `device_unavailable`. A redial that stayed up longer than the longest pause, eight seconds on the link's clock, ends the run, so its loss is redialled at once as the first of a new one. A redial lost before its own cursor ends it as well. A pipe that died before the first cursor came back ends it with `cursor_unknown` (section 6) when the caller gave no `from_seq`, `from_turn` or `replay`. The per-call route resumes its reach by the same rule (`link/redial.ts`). Over herdr-core, where a subscription is a chain of short reads that each print their events and then the `seq` they read up to, the cursor that comes first is the `seq` before the first read's first event, or, with none, the one that read reached.
- An error reply carries code 1 for a request that failed on the host with an error of its own, and code 2 for one the host read after it said goodbye and did not dispatch.
- `cli.ts link serve` exits when the pipe ends or after `close`. After 60 000 ms with no call and no subscription it says goodbye: it dispatches nothing more, answers each request it still reads with code 2, and ends the pipe itself 60 000 ms later unless the caller ended it first. A quiet subscription keeps it serving.
- `scripts/tests/fixtures/link/frames.ndjson` holds a line of every frame kind, the error reply and the `end` with an error included.

## 9. The conformance kit

`scripts/tests/link-conformance.test.ts` runs clauses L01 to L36 (`scripts/tests/support/link-kit/`) against a fault pipe and a virtual clock, so no clause waits on real time or a real outage. Each line names the routes the clause runs on. On the pipe route a clause opens its link over the kit's provider directly (`pipe`), and some clauses also on the link route selection hands out once that provider is passed to `connect({ pipes })` (`selected`), both on the virtual clock. The per-call route runs over ssh and, where a clause names it, over herdr-core.

`scripts/tests/link-provider.test.ts` runs the whole kit again, L01 to L36, on the local and pipe routes (the per-call route needs `hc` or `ssh`, which that file runs without, so the per-call cases are the only ones it leaves out), every pipe opened through a provider the test defines, `{ name, private, open }`, as `connect({ pipes })` takes one. L16's `watch --all`, and the file's own tests of a thread made over the provider, pass it to `connect({ pipes })` and go through the selection on the system clock.

- L01 (pipe): every frame kind round-trips to `frames.ndjson`.
- L02 (pipe): replies out of order and two subscriptions, their bytes split inside characters, each reach their own consumer.
- L03 (pipe): a call before `hello`, a reused id and a line that is not JSON dispatch nothing and close the pipe.
- L04 (pipe): two concurrent first calls send exactly one `hello`.
- L05 (pipe): a host that offers only link 2 is `unsupported`, and no call is sent.
- L06 (pipe): an op absent from `hello.ops` is `unsupported` with the host's revision, and no call is sent.
- L07 (pipe): a usage exit 2 with empty stdout is `old_skill`, on any line of stderr; another early exit or the `hello` deadline is `not_reached`, with no fallback.
- L08 (pipe): a pipe that ends before the request line is written answers `not_reached`, counts as not delivered and sends nothing; a read lost the same way is `not_reached` and sent nothing.
- L09 (pipe): a write cut after its request line answers `delivery_unknown` and was sent once.
- L10 (pipe): a read cut after its request line is sent once more on a fresh pipe, and answered.
- L11 (pipe): a reply cut in the middle of its line leaves a write unknown; one cut before its newline, or inside a character of more than one byte, is never parsed, and a read is sent again.
- L12 (pipe, selected): an abort before the write sends nothing; after it, one `cancel`, reason `aborted`, and the late reply dropped.
- L13 (pipe, selected): past a call's deadline the call is `unanswered`; past `hello`'s it is `not_reached`.
- L14 (local, exec over ssh and herdr-core, pipe): the first value of a subscription is the cursor.
- L15 (pipe, exec over ssh and herdr-core): a pipe, a reach or a read chain lost after `seq` 4 was handed over is opened again from `seq` 5, with no repeat and no gap.
- L16 (pipe, exec over ssh and herdr-core): a cut before the cursor with no start ends with `cursor_unknown`, and `watch --all` prints one notice.
- L17 (pipe): a consumer that stops pulling receives at most 64 further events while a second subscription keeps flowing.
- L18 (pipe, selected, exec over ssh and herdr-core): `return()` on one iterator ends that subscription only (the pipe route sends `cancel` for it, the per-call route stops its reach), and its pending `next()` resolves done.
- L19 (pipe, exec): a call carries `env_given` and `env` exactly where the registry says, and a handed value appears nowhere else, no argv included.
- L20 (pipe): two interleaved calls with different handed maps each run with their own, and the server's `process.env` is unchanged.
- L21 (pipe): a pipe that is not private refuses a client made with `connect({ env })` before a byte is written.
- L22 (local, exec, pipe): one scripted sequence of calls answers the same on each route once `details.link` is dropped.
- L23 (pipe): the server stops dispatching at 60 000 idle ms and not at 59 999, ends 60 000 ms later, and stays while a quiet subscription is open.
- L24 (pipe, selected): a pipe killed while a turn runs: a fresh client later reads `success` for that turn.
- L25 (local, exec, pipe, selected): `close()` twice tears down once, and a later call, `hello` or subscription answers `link_closed`; on the per-call route no reach starts.
- L26 (pipe): an op that fails on the host with an error of its own answers that call alone; the call beside it is answered, and the pipe keeps serving.
- L27 (pipe): a subscription that fails on the host with an error of its own ends with that error alone; the call beside it is answered, and the pipe keeps serving.
- L28 (pipe): a call past its deadline while the pipe carries other replies times out alone; the call beside it is answered, and the pipe keeps serving.
- L29 (pipe): a call past its deadline on a pipe that carried nothing back since it went out ends that pipe at once; a read's one resend goes to a fresh pipe and is answered.
- L30 (pipe): a request the host reads after its goodbye is answered not dispatched; it goes once more on a fresh pipe and runs once, and the caller ends the old pipe.
- L31 (pipe): a pipe idle as long as a host waits before its goodbye takes no new request; the caller ends it, and the call goes to a fresh pipe.
- L32 (pipe, exec over ssh): a subscription lost right after each redial heard its start is redialled five times, after pauses of 1, 2, 4 and 8 s, then ends with the loss.
- L33 (pipe): a subscription lost each time a redial has stayed up longer than the longest pause is redialled at once every time, past five losses, and ends only as its host ends it.
- L34 (local, exec over ssh, pipe): one of two clients of a caller closes: its own subscription ends, and the other's goes on to its next event.
- L35 (selected): one of two clients of a caller closes: its own call under way is stopped (`aborted`), and the other's call under way is answered.
- L36 (selected): a subscription whose own link is open, on a pipe another link of its caller ended, ends with `link_closed`, never done.

`scripts/tests/link-select.test.ts` takes each branch of section 3, `scripts/tests/link-choice.test.ts` how long a choice is held and what a client's `close()` ends, and `scripts/tests/mixed-version.test.ts` runs older revisions of this skill against this one in both directions.

## 10. Removing the older-skill fallback

A skill from before the pipe route has no `link serve`, and section 3 says what a caller does then: it records `old_skill` in its link record and answers the call on the per-call route, which that skill still speaks. That fallback is temporary. It is removed in this order:

1. One release before it is removed, the fallback becomes a refusal: `unsupported`, with `details.reason: "link_serve_missing"` and `next_action: device("<name>").install()`. That is what `FAP_DRIVERS_LINK=pipe` answers today.
2. The `old_skill` branch of `link/select.ts` may be deleted once both of these hold:
   - No caller has recorded `old_skill` for 14 days: no `<state_dir>/links/<device>.json` on any machine holds `route.reason: "old_skill"` with a `route.at` in the last 14 days.
   - `fleet()` shows every machine of `devices()` at a `skill_head` that contains the commit that turned the pipe route on, `feat(link): calls to another machine ride one pipe where one can be held` (`46bb64e`). In a clone of this skill, `git merge-base --is-ancestor 46bb64e <skill_head>` exits 0 for each.

Until then a machine on the new skill keeps answering what older callers send it: `call`, `call-forwarded`, `poll` and `events`, the `caller_outdated` refusal included.

## 11. What is not built

- A relay provider. The account relay carries `omo` threads today (`references/harnesses.md`), and no `PipeProvider` rides it yet. One is meant to be handed in through `connect({ pipes })`; section 5 and the kit say what it has to keep.
- A host process that stays up. `cli.ts link serve` lives as long as its pipe, plus up to two minutes when idle: one before it says goodbye, and one after. Nothing listens on a socket, and a call on this machine runs in the calling process.
- A pipe over herdr-core. herdr-core hands back a command's output only once the command has exited, so a machine it alone reaches stays on the per-call route.
