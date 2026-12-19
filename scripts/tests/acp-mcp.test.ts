import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { parseFacts } from "../src/conformance/protocol.ts";
import { isRecord } from "../src/core/disk/files.ts";
import {
  MCP_PREFIX,
  mintedName,
  type McpServerInput,
} from "../src/core/env-secrets/mcp-servers.ts";
import { ok, quiet, quietAll, refusal, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A12-MCP and the session open's other fields on v1 and v2 (plan 5.4): thread_create's MCP
// servers, additional directories and system prompt reach the agent on every session open, each
// only when the agent advertises it and refused at create when it does not; the servers' secrets
// are handed values, so nothing the thread writes holds them, and a send that would start a
// runner without them is refused, naming the re-hand path.

const FAKE_ACP = join(import.meta.dir, "support", "fake-acp.ts");
const TOKEN = "ghp_7Qk2Vb9XrT4mLw8sZp3nYc6dHf1jEa5uGi0o";
const CREDENTIAL = "sk-live-51NzQe8RtYw3UiOp7AsDf2GhJk";
const BEARER = `Bearer ${CREDENTIAL}`;
const V1_ALL = {
  loadSession: true,
  mcpCapabilities: { http: true, sse: true },
  sessionCapabilities: {
    resume: {},
    close: {},
    additionalDirectories: {},
    systemPrompt: { mode: { override: {} } },
  },
};
const V2_ALL = {
  session: {
    mcp: { stdio: {}, http: {} },
    additionalDirectories: {},
    systemPrompt: {},
  },
};

let rig: Rig;
let client: Harness;
let extra: string;
const start = (fake: object) => {
  const drivers = join(rig.base, "drivers");
  mkdirSync(drivers, { recursive: true });
  const spec = { fap: 1, id: "mcp", label: "An ACP stand-in", wire: "acp", command: [FAKE_ACP] };
  writeFileSync(join(drivers, "mcp.json"), JSON.stringify(spec));
  rig.set("FAKE_ACP", JSON.stringify(fake));
  rig.set("HARNESS_KIT_RECORD", join(rig.base, "facts.ndjson"));
  client = connect({ env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers }, home: rig.base });
};
beforeEach(() => {
  rig = makeRig();
  extra = join(rig.base, "extra");
  mkdirSync(extra);
});
afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

const servers = [
  {
    name: "files",
    command: "/usr/bin/mcp-files",
    args: ["--root", "/srv"],
    env: [{ name: "GITHUB_TOKEN", value: TOKEN }],
  },
  {
    type: "http",
    name: "search",
    url: "https://mcp.example.test/search",
    headers: [{ name: "Authorization", value: BEARER }],
  },
] as const;

// Every params object the agent read for `method`, in order.
const sent = (method: string) =>
  parseFacts(readFileSync(join(rig.base, "facts.ndjson"), "utf8")).flatMap((fact) => {
    if (fact.kind !== "stdin") return [];
    const frame: unknown = JSON.parse(fact.text);
    return isRecord(frame) && frame["method"] === method && isRecord(frame["params"])
      ? [frame["params"]]
      : [];
  });

// Every file under the rig, but the agent's own record of what it was sent.
const written = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (path === join(rig.base, "facts.ndjson")) return [];
    return statSync(path).isDirectory() ? written(path) : [path];
  });

// Read once no runner holds the thread, after every file it wrote.
const holding = async (thread: string, secret: string) => {
  await quiet(client, thread);
  return written(rig.base).filter((path) => readFileSync(path, "latin1").includes(secret));
};

test("v1: servers, directories and prompt reach session/new, the secrets reach nothing the thread writes", async () => {
  start({
    caps: V1_ALL,
    // The agent repeats both secrets back, in its text and in a tool call's input.
    updates: [
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `t=${TOKEN} h=${BEARER} alone=${CREDENTIAL}` },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "c1",
        title: "auth",
        status: "completed",
        rawInput: { token: TOKEN, header: BEARER, credential: CREDENTIAL },
      },
    ],
  });
  const made = ok(
    await client.thread_create({
      harness: "mcp",
      prompt: "one",
      add_dirs: [extra],
      system_prompt: { text: "Answer in French.", mode: "override" },
      mcp_servers: [...servers],
    }),
  );
  const thread = made.thread.thread;
  const read = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  const text = JSON.stringify(read);
  expect({
    status: read.turn?.status,
    open: sent("session/new").at(0),
    masked: !text.includes(TOKEN) && !text.includes(CREDENTIAL),
    token: await holding(thread, TOKEN),
    bearer: await holding(thread, CREDENTIAL),
  }).toEqual({
    status: "success",
    open: {
      cwd: expect.any(String),
      mcpServers: [
        {
          name: "files",
          command: "/usr/bin/mcp-files",
          args: ["--root", "/srv"],
          env: [{ name: "GITHUB_TOKEN", value: TOKEN }],
        },
        {
          type: "http",
          name: "search",
          url: "https://mcp.example.test/search",
          headers: [{ name: "Authorization", value: BEARER }],
        },
      ],
      additionalDirectories: [realpathSync(extra)],
      systemPrompt: { mode: "override", content: [{ type: "text", text: "Answer in French." }] },
    },
    masked: true,
    token: [],
    bearer: [],
  });
});

test("the record holds handed names only, and a send re-hands them for the next runner's resume", async () => {
  start({ caps: V1_ALL });
  const thread = ok(
    await client.thread_create({ harness: "mcp", prompt: "one", mcp_servers: [...servers] }),
  ).thread.thread;
  ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  // The first runner has let the thread go: a send now starts one that holds nothing.
  await quiet(client, thread);
  const record = readFileSync(join(rig.base, "state", "threads", thread, "thread.json"), "utf8");
  const bare = await client.thread_send({ thread, message: "two" });
  // A name of omo's own namespace in a client's env is never a handed value: it stands for nothing.
  const spoofed = connect({
    env: {
      ...testEnv(rig),
      FAP_DRIVERS_PATH: join(rig.base, "drivers"),
      [mintedName("files", "GITHUB_TOKEN")]: TOKEN,
    },
    home: rig.base,
  });
  const spoof = await spoofed.thread_send({ thread, message: "two" });
  await quietAll(spoofed);
  const unknown = await client.thread_send({
    thread,
    message: "two",
    mcp_values: [{ server: "files", name: "NOPE", value: TOKEN }],
  });
  ok(
    await client.thread_send({
      thread,
      message: "two",
      mcp_values: [
        { server: "files", name: "GITHUB_TOKEN", value: TOKEN },
        { server: "search", name: "Authorization", value: BEARER },
      ],
    }),
  );
  const second = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  const resumed = sent("session/resume").at(-1);
  expect({
    names: record.includes('"$handed"') && !record.includes(TOKEN) && !record.includes(BEARER),
    bare: refusal(bare),
    spoof: refusal(spoof),
    unknown: refusal(unknown).code,
    second: second.turn?.status,
    resumed: isRecord(resumed) ? resumed["mcpServers"] : undefined,
    token: await holding(thread, TOKEN),
  }).toEqual({
    names: true,
    bare: { code: "unsupported", reason: "env_not_applied" },
    spoof: { code: "unsupported", reason: "env_not_applied" },
    unknown: "invalid_arguments",
    second: "success",
    resumed: [
      expect.objectContaining({ name: "files", env: [{ name: "GITHUB_TOKEN", value: TOKEN }] }),
      expect.objectContaining({
        name: "search",
        headers: [{ name: "Authorization", value: BEARER }],
      }),
    ],
    token: [],
  });
});

test("what the agent does not advertise is refused at thread_create, never dropped", async () => {
  start({ caps: { sessionCapabilities: { resume: {}, close: {} } } });
  const reason = async (input: object) => {
    const answer = await client.thread_create({ harness: "mcp", prompt: "one", ...input });
    const body = refusal(answer);
    const answered = answer.kind === "error" ? answer.error.details?.["surfaces"] : undefined;
    // Each surface of the harness says why it cannot run the thread.
    return [
      body.code,
      Array.isArray(answered) ? [...new Set(answered.map((each) => each.reason))] : body.reason,
    ];
  };
  expect({
    http: await reason({ mcp_servers: [servers[1]] }),
    dirs: await reason({ add_dirs: [extra] }),
    prompt: await reason({ system_prompt: "Answer in French." }),
    // stdio is every v1 agent's: it needs no capability.
    stdio: (await client.thread_create({ harness: "mcp", mcp_servers: [servers[0]] })).kind,
    relative: refusal(
      await client.thread_create({
        harness: "mcp",
        mcp_servers: [{ name: "x", command: "mcp-files" }],
      }),
    ).code,
  }).toEqual({
    http: ["unsupported", ["mcp_unsupported"]],
    dirs: ["unsupported", ["add_dirs_unsupported"]],
    prompt: ["unsupported", ["system_prompt_unsupported"]],
    stdio: "ok",
    relative: "invalid_arguments",
  });
});

test("an override prompt needs the override mode, and append needs only the capability", async () => {
  start({ caps: { sessionCapabilities: { resume: {}, close: {}, systemPrompt: {} } } });
  const override = await client.thread_create({
    harness: "mcp",
    system_prompt: { text: "x", mode: "override" },
  });
  const append = await client.thread_create({ harness: "mcp", system_prompt: "x" });
  expect([refusal(override).code, append.kind]).toEqual(["unsupported", "ok"]);
});

test("v2: stdio servers carry their type and need session.mcp.stdio", async () => {
  start({ versions: [2], caps: V2_ALL });
  const thread = ok(
    await client.thread_create({
      harness: "mcp",
      prompt: "one",
      add_dirs: [extra],
      system_prompt: "Answer in French.",
      mcp_servers: [servers[0]],
    }),
  ).thread.thread;
  const read = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  const open = sent("session/new").at(0);
  expect({
    status: read.turn?.status,
    servers: isRecord(open) ? open["mcpServers"] : undefined,
    dirs: isRecord(open) ? open["additionalDirectories"] : undefined,
    prompt: isRecord(open) ? open["systemPrompt"] : undefined,
    token: await holding(thread, TOKEN),
  }).toEqual({
    status: "success",
    servers: [{ type: "stdio", ...servers[0] }],
    dirs: [realpathSync(extra)],
    prompt: { mode: "append", content: [{ type: "text", text: "Answer in French." }] },
    token: [],
  });
});

const FORKING = {
  loadSession: true,
  sessionCapabilities: { resume: {}, close: {}, fork: {}, systemPrompt: {} },
};

// A fork opens its copy with its own servers and prompt and inherits none of the source's.
test("a fork opens with the new thread's servers and prompt, never the source's", async () => {
  start({ caps: FORKING });
  const source = ok(
    await client.thread_create({
      harness: "mcp",
      prompt: "one",
      system_prompt: "Answer in French.",
      mcp_servers: [servers[0]],
    }),
  ).thread.thread;
  ok(await client.thread_read({ thread: source, wait_ms: WAIT_MS }));
  await quiet(client, source);
  const bare = await client.thread_create({ harness: "mcp", fork_from: source });
  const own = await client.thread_create({
    harness: "mcp",
    fork_from: source,
    system_prompt: "Answer in German.",
    mcp_servers: [{ ...servers[0], name: "other" }],
  });
  const [first, second] = sent("session/fork");
  expect({
    bare: bare.kind,
    own: own.kind,
    first: [first?.["mcpServers"], first?.["systemPrompt"]],
    second: [
      Array.isArray(second?.["mcpServers"])
        ? second["mcpServers"].map((each) => isRecord(each) && each["name"])
        : undefined,
      second?.["systemPrompt"],
    ],
    token: await holding(source, TOKEN),
  }).toEqual({
    bare: "ok",
    own: "ok",
    first: [[], undefined],
    second: [["other"], { mode: "append", content: [{ type: "text", text: "Answer in German." }] }],
    token: [],
  });
});

// What a terminal the host runs for the agent is given: the runner's environment, which holds what
// connect({ env }) handed and never an MCP server's secret (those go only in the session open).
test("a terminal the agent runs gets no MCP server secret in its environment", async () => {
  const call = (id: string, method: string, params: object) => ({
    send: { id, method, params: { sessionId: "$sessionId", ...params } },
  });
  start({
    caps: V1_ALL,
    script: [
      call("t0", "terminal/create", { command: "env" }),
      call("t1", "terminal/wait_for_exit", { terminalId: "$terminalId" }),
      call("t2", "terminal/output", { terminalId: "$terminalId" }),
    ],
  });
  const thread = ok(
    await client.thread_create({
      harness: "mcp",
      prompt: "one",
      permission_preset: "full-access",
      mcp_servers: [...servers],
    }),
  ).thread.thread;
  const read = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  await quiet(client, thread);
  const replies = parseFacts(readFileSync(join(rig.base, "facts.ndjson"), "utf8")).flatMap(
    (fact) => (fact.kind === "stdin" ? [fact.text] : []),
  );
  const output = replies.find((text) => text.includes('"t2"')) ?? "";
  expect({
    status: read.turn?.status,
    ran: output.includes("PATH="),
    names: output.includes(MCP_PREFIX),
    token: output.includes(TOKEN) || output.includes(CREDENTIAL),
  }).toEqual({ status: "success", ran: true, names: false, token: false });
});

// A secret is hidden whole and by every space-separated piece of the mask floor or more, so a
// shorter one would be stored where it stands: thread_create refuses it, naming server and value.
test("an MCP secret with a piece too short to mask alone is refused at create", async () => {
  start({ caps: V1_ALL });
  const create = (entry: McpServerInput) =>
    client.thread_create({ harness: "mcp", mcp_servers: [entry] });
  const short = await create({
    name: "s",
    command: "/bin/x",
    env: [{ name: "K", value: "abc1234" }],
  });
  const bearer = await create({
    type: "http",
    name: "h",
    url: "https://x.test",
    headers: [{ name: "Authorization", value: "Bearer abc1234" }],
  });
  const spaced = await create({
    name: "p",
    command: "/bin/x",
    env: [{ name: "K", value: "longenough tiny" }],
  });
  const scheme = await create({
    type: "http",
    name: "ok",
    url: "https://x.test",
    headers: [{ name: "Authorization", value: `Bearer ${CREDENTIAL}` }],
  });
  const detail = (answer: typeof short) =>
    answer.kind === "error"
      ? [
          answer.error.details?.["reason"],
          answer.error.details?.["server"],
          answer.error.details?.["name"],
        ]
      : [answer.kind];
  expect({
    short: detail(short),
    bearer: detail(bearer),
    spaced: detail(spaced),
    scheme: scheme.kind,
    leaked: JSON.stringify([short, bearer, spaced]).includes("abc1234"),
  }).toEqual({
    short: ["secret_too_short_to_mask", "s", "K"],
    bearer: ["secret_too_short_to_mask", "h", "Authorization"],
    spaced: ["secret_too_short_to_mask", "p", "K"],
    scheme: "ok",
    leaked: false,
  });
});

test("the floor holds for every scheme word, every piece, env values and a re-handed value", async () => {
  start({ caps: V1_ALL });
  const header = (value: string) =>
    client.thread_create({
      harness: "mcp",
      mcp_servers: [
        {
          type: "http",
          name: "h",
          url: "https://x.test",
          headers: [{ name: "Authorization", value }],
        },
      ],
    });
  const env = (value: string) =>
    client.thread_create({
      harness: "mcp",
      mcp_servers: [{ name: "e", command: "/bin/x", env: [{ name: "K", value }] }],
    });
  const reason = (answer: Awaited<ReturnType<typeof header>>) =>
    answer.kind === "error" ? answer.error.details?.["reason"] : answer.kind;
  const outcomes = {
    notScheme: reason(await header("tok_123 long-credential-0001")),
    loneScheme: reason(await header("Bearer")),
    middle: reason(await header("Bearer short1 longcredential1234")),
    envScheme: reason(await env("Bearer longcredential1234")),
    lowerScheme: reason(await header(`bearer ${CREDENTIAL}`)),
    basic: reason(await header("Basic dXNlcjpwYXNzd29yZA==")),
  };
  // A thread made with a long credential is re-handed a short one: refused before anything is queued.
  const thread = ok(
    await client.thread_create({ harness: "mcp", prompt: "one", mcp_servers: [servers[1]] }),
  ).thread.thread;
  ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  await quiet(client, thread);
  const rehand = await client.thread_send({
    thread,
    message: "two",
    mcp_values: [{ server: "search", name: "Authorization", value: "Bearer abc1234" }],
  });
  expect({
    ...outcomes,
    rehand:
      rehand.kind === "error"
        ? [
            rehand.error.details?.["reason"],
            rehand.error.details?.["server"],
            rehand.error.details?.["name"],
          ]
        : rehand.kind,
    named: JSON.stringify(rehand).includes(MCP_PREFIX),
  }).toEqual({
    notScheme: "secret_too_short_to_mask",
    loneScheme: "secret_too_short_to_mask",
    middle: "secret_too_short_to_mask",
    envScheme: "secret_too_short_to_mask",
    lowerScheme: "ok",
    basic: "ok",
    rehand: ["secret_too_short_to_mask", "search", "Authorization"],
    named: false,
  });
});

// sisyphuslabs/omo-harness-skill#214's review (comment 7318899461): the two mutants no test killed.
test("an env value re-handed at send gets no scheme-word exemption, and a short one is refused by its server and name", async () => {
  start({ caps: V1_ALL });
  const thread = ok(
    await client.thread_create({ harness: "mcp", prompt: "one", mcp_servers: [servers[0]] }),
  ).thread.thread;
  ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  await quiet(client, thread);
  const rehand = (value: string) =>
    client.thread_send({
      thread,
      message: "two",
      mcp_values: [{ server: "files", name: "GITHUB_TOKEN", value }],
    });
  const detail = (answer: Awaited<ReturnType<typeof rehand>>) =>
    answer.kind === "error"
      ? [
          answer.error.details?.["reason"],
          answer.error.details?.["server"],
          answer.error.details?.["name"],
        ]
      : [answer.kind];
  const scheme = await rehand("Bearer longcredential1234");
  const short = await rehand("abc1234");
  expect({
    scheme: detail(scheme),
    short: detail(short),
    named: JSON.stringify(short).includes(MCP_PREFIX),
  }).toEqual({
    scheme: ["secret_too_short_to_mask", "files", "GITHUB_TOKEN"],
    short: ["secret_too_short_to_mask", "files", "GITHUB_TOKEN"],
    named: false,
  });
});
