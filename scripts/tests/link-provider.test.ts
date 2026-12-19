import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Pipe, type PipeProvider } from "../sdk.ts";
import { isRecord } from "../src/core/disk/files.ts";
import { recordOf } from "../src/link/record.ts";
import { closeLinks } from "../src/link/select.ts";
import { serveLink } from "../src/link/serve.ts";
import { ok, refusal, testEnv } from "./support/client.ts";
import { pipePair, type PipePair } from "./support/fault-pipe.ts";
import { closingClauses } from "./support/link-kit/closing.ts";
import { envelopeClauses } from "./support/link-kit/envelope.ts";
import { failureClauses } from "./support/link-kit/failures.ts";
import { useKit } from "./support/link-kit/kit.ts";
import { parityClauses } from "./support/link-kit/parity.ts";
import { protocolClauses } from "./support/link-kit/protocol.ts";
import { redialClauses } from "./support/link-kit/redials.ts";
import { serverClauses } from "./support/link-kit/server.ts";
import { sharedPipeClauses } from "./support/link-kit/shared-pipe.ts";
import { streamClauses } from "./support/link-kit/streams.ts";
import { skillAt, writeLinks } from "./support/old-skill.ts";
import { CHOOSING } from "./support/reach.ts";

// A new route to other machines is one provider passed to connect({ pipes }). This file's has no
// shell and no process behind it: an in-memory pipe pair whose far end is this SDK's own server on
// a second state folder, the kit's far home. The whole Link kit, L01 to L36, runs its pipe clauses
// over it, compared with the local route (the exec route needs hc or ssh, which this file runs
// without, so its clauses are the only ones left out). A clause
// opens its link over the provider as route selection opens a passed one, but on the kit's
// virtual clock, where selection's would be the system's; L16's watch --all passes it to
// connect({ pipes }) and goes through the selection. A thread is made, sent to, followed and
// closed through connect() itself with neither hc nor ssh on PATH and no transport named, and an
// older skill reads the pointer that leaves; a provider that is not private refuses a client
// given env.

const memoryPipes = (
  device: string,
  open: () => Promise<Pipe | undefined>,
  privacy = true,
): PipeProvider => ({
  name: "memory",
  private: privacy,
  open: (asked) => (asked === device ? open() : Promise.resolve(undefined)),
});

// The kit's pipes for a clause, each opened through this file's provider.
const kit = useKit({
  provider: (made, device) => memoryPipes(device, () => made.open(device), made.private),
});
const routes = ["local", "pipe"] as const;
protocolClauses(kit);
failureClauses(kit);
streamClauses(kit, routes);
envelopeClauses(kit, routes);
parityClauses(kit, routes);
serverClauses(kit);
sharedPipeClauses(kit);
redialClauses(kit, routes);
closingClauses(kit, routes);

// A PATH of bun and the POSIX programs a thread runs with here (sh, tail and mkfifo for a turn and
// its handed env, ps for the echo stand-in's start), and git and tar, which unpack the older skill:
// neither hc nor ssh. It leads this process's own PATH for the kit's hosts, and is the whole PATH
// where a test says so.
const outer = process.env["PATH"];
let bare = "";
beforeAll(() => {
  bare = mkdtempSync(join(tmpdir(), "link-provider-"));
  symlinkSync(process.execPath, join(bare, "bun"));
  for (const program of ["sh", "tail", "mkfifo", "ps", "git", "tar"]) {
    const found = Bun.which(program) ?? Bun.which(program, { PATH: "/usr/bin:/bin" });
    if (found === null) throw new Error(`${program} is not installed, and this file needs it`);
    symlinkSync(found, join(bare, program));
  }
  process.env["PATH"] = `${bare}:${outer ?? ""}`;
});
afterAll(() => {
  if (outer === undefined) delete process.env["PATH"];
  else process.env["PATH"] = outer;
  rmSync(bare, { recursive: true, force: true });
});

// A client whose one way to "box" is a provider passed to connect({ pipes }), an in-memory pipe to
// the kit's far home served in this process: neither hc nor ssh is on its PATH, and it names no
// transport (the kit clears FAP_DRIVERS_TRANSPORT from the environment testEnv copies).
const pipedBox = () => {
  const { rig, clock } = kit();
  const pairs: PipePair[] = [];
  const hosts: Promise<void>[] = [];
  const memory = memoryPipes("box", () => {
    const pair = pipePair();
    pairs.push(pair);
    hosts.push(serveLink(pair.far, clock.clock));
    return Promise.resolve(pair.near);
  });
  const client = connect({
    env: { ...testEnv(rig), PATH: bare, FAP_DRIVERS_LINK: "" },
    home: rig.base,
    pipes: [memory],
  });
  const end = async () => {
    await closeLinks();
    for (const pair of pairs) pair.cut();
    await Promise.all(hosts);
  };
  return { rig, client, pairs, end };
};

test("a thread is created, sent to, followed and closed through a provider passed to connect({ pipes }), ahead of links.json, with neither hc nor ssh on PATH and no transport named", async () => {
  const { rig, client, pairs, end } = pipedBox();
  // The host serves the far home with the same PATH; the kit puts its own back after the test.
  process.env["PATH"] = bare;
  // A command for the device that cannot run: links.json is asked only after the passed pipes.
  writeLinks(rig.base, { box: ["false"] });

  try {
    const made = ok(
      await client.device("box").thread_create({ harness: "echo", name: "afar", prompt: "hello" }),
    );
    ok(await client.thread_send({ thread: made.thread.thread, message: "again" }));
    const events = await Array.fromAsync(
      client.events({
        thread: made.thread.thread,
        all_scope: true,
        replay: true,
        until_idle: true,
      }),
    );
    const closed = await client.thread_close({ thread: made.thread.thread });

    expect({
      onPath: [Bun.which("hc", { PATH: bare }), Bun.which("ssh", { PATH: bare })],
      transport: client.settings.env["FAP_DRIVERS_TRANSPORT"],
      replies: events.flatMap((event) => (event.kind === "assistant" ? [event.text] : [])),
      closed: refusal(closed),
      route: (await recordOf(client.settings.stateDir, "box"))?.route,
      pipes: pairs.length,
    }).toEqual({
      onPath: [null, null],
      transport: undefined,
      replies: ["echo: hello", "echo: again"],
      closed: { code: "ok" },
      route: { kind: "pipe", via: "memory", at: expect.any(String) },
      pipes: 1,
    });
  } finally {
    await end();
  }
});

// The oldest skill this one is tested against (mixed-version.test.ts). It reads a pointer as this
// skill does: a reach it does not know makes the state folder corrupt.
const OLDER = "d01c0c8881cd";

test(`a skill on ${OLDER}, reading the same state folder, lists the thread a create over a passed pipe left`, async () => {
  const tree = await skillAt(OLDER, join(kit().rig.base, `skill-${OLDER}`));
  const { rig, client, end } = pipedBox();

  try {
    const made = ok(
      await client.device("box").thread_create({ harness: "echo", name: "afar", prompt: "hello" }),
    );
    // Its own command line on this machine; the stand-in hc it finds first fails, so box does not
    // answer it and the row it lists is the pointer's alone.
    const older = Bun.spawn(
      [process.execPath, join(tree, "scripts", "cli.ts"), "call", "thread_list"],
      {
        // A machine running both skills still sets the name the older one reads.
        env: { ...testEnv(rig), OMO_HARNESS_STATE: testEnv(rig)["FAP_DRIVERS_STATE"] ?? "" },
        stdin: new Blob(["{}"]),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [answer, complaint] = await Promise.all([
      new Response(older.stdout).text(),
      new Response(older.stderr).text(),
    ]);
    // A skill that cannot read the state folder says why on stderr, and prints no answer.
    const listed: unknown = answer === "" ? complaint : JSON.parse(answer);
    const rows = isRecord(listed) && Array.isArray(listed["threads"]) ? listed["threads"] : [];

    expect({
      kind: isRecord(listed) ? listed["kind"] : listed,
      rows: rows.filter((row) => isRecord(row) && row["device"] === "box"),
    }).toEqual({
      kind: "ok",
      rows: [
        expect.objectContaining({
          thread: `box/${made.thread.thread}`,
          name: "afar",
          state: "open",
          stale: true,
        }),
      ],
    });
  } finally {
    await end();
  }
});

test("a device the provider answers nothing for takes the route it would take without it", async () => {
  const { rig } = kit();
  const asked: string[] = [];
  const memory = memoryPipes("box", () => Promise.reject(new Error("box is not called here")));
  const counting: PipeProvider = {
    ...memory,
    open: (device) => {
      asked.push(device);
      return memory.open(device);
    },
  };
  const client = connect({
    env: { ...testEnv(rig), PATH: bare, ...CHOOSING },
    home: rig.base,
    pipes: [counting],
  });

  const listed = await client.device("elsewhere").thread_list({});

  expect({ asked, answered: refusal(listed) }).toEqual({
    asked: ["elsewhere"],
    answered: { code: "unsupported", reason: "no_transport" },
  });
});

test("clients that differ only in the pipes they pass choose their routes apart", async () => {
  const { rig } = kit();
  const asked: string[] = [];
  const counting = (name: string): PipeProvider => ({
    name,
    private: true,
    open: (device) => {
      asked.push(`${name} ${device}`);
      return Promise.resolve(undefined);
    },
  });
  const env = { ...testEnv(rig), PATH: bare, ...CHOOSING };

  for (const name of ["first", "second"])
    await connect({ env, home: rig.base, pipes: [counting(name)] })
      .device("elsewhere")
      .thread_list({});

  expect(asked).toEqual(["first elsewhere", "second elsewhere"]);
});

test("a provider that is not private refuses a client made with connect({ env }), and is never opened", async () => {
  let opens = 0;
  const shared: PipeProvider = {
    name: "shared",
    private: false,
    open: () => {
      opens += 1;
      return Promise.resolve(undefined);
    },
  };
  const client = connect({ env: { X: "1" }, home: kit().rig.base, pipes: [shared] });

  const listed = await client.device("box").thread_list({});

  expect({ answered: refusal(listed), opens }).toEqual({
    answered: { code: "unsupported", reason: "env_not_private" },
    opens: 0,
  });
});
