import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { op_list, type Harness } from "../sdk.ts";
import { isRecord, type Json } from "../src/core/disk/files.ts";
import { clientFor, ok, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { unknownHost } from "./support/unknown-host.ts";

const CLI = join(import.meta.dir, "..", "cli.ts");
const META = "io.modelcontextprotocol/";

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

// Each session pins its revision instead of negotiating one: the legacy path opens with
// initialize at 2025-06-18, the stateless path carries 2026-07-28 in every request's _meta. Every
// reply is checked for the shape of its revision, so a test cannot pass on the other path.
const LEGACY = "2025-06-18";
const MODERN = "2026-07-28";
const REVISIONS = [LEGACY, MODERN] as const;
type Revision = (typeof REVISIONS)[number];

type Frame = { readonly method: string; readonly params: Json };

const INITIALIZE: Frame = {
  method: "initialize",
  params: {
    protocolVersion: LEGACY,
    capabilities: {},
    clientInfo: { name: "mcp-face", version: "0" },
  },
};
const FRAMED: Readonly<Record<Revision, (frames: readonly Frame[]) => readonly Frame[]>> = {
  [LEGACY]: (frames) => [INITIALIZE, ...frames],
  [MODERN]: (frames) =>
    frames.map(({ method, params }) => ({
      method,
      params: {
        ...params,
        _meta: { [`${META}protocolVersion`]: MODERN, [`${META}clientCapabilities`]: {} },
      },
    })),
};
const RESULT_TYPE: Readonly<Record<Revision, string | undefined>> = {
  [LEGACY]: undefined,
  [MODERN]: "complete",
};
const OPENED: Readonly<Record<Revision, readonly string[]>> = {
  [LEGACY]: [LEGACY],
  [MODERN]: [],
};
const LABEL: Readonly<Record<Revision, string>> = {
  [LEGACY]: `initialize at ${LEGACY}`,
  [MODERN]: MODERN,
};

const fieldsOf = (value: unknown): Json => {
  if (!isRecord(value)) throw new Error(`expected an object, got ${JSON.stringify(value)}`);
  return value;
};

const session = async (
  revision: Revision,
  frames: readonly Frame[],
  flags: readonly string[] = [],
  env = testEnv(rig),
): Promise<Json[]> => {
  const framed = FRAMED[revision](frames);
  const input = framed.map((frame, id) => `${JSON.stringify({ jsonrpc: "2.0", id, ...frame })}\n`);
  const child = Bun.spawn([process.execPath, CLI, "mcp", ...flags], {
    env,
    stdin: new Blob(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ code, stderr }).toMatchObject({ code: 0 });
  const replies = new Map(
    stdout
      .trim()
      .split("\n")
      .map((line) => fieldsOf(JSON.parse(line)))
      .map((reply) => [reply["id"], reply]),
  );
  const results = framed.map((_, id) => {
    const reply = fieldsOf(replies.get(id));
    expect(reply["error"]).toBeUndefined();
    return fieldsOf(reply["result"]);
  });
  const opening = framed.length - frames.length;
  const opened = results.slice(0, opening).map((result) => result["protocolVersion"]);
  expect(opened).toEqual([...OPENED[revision]]);
  const answered = results.slice(opening);
  for (const result of answered) expect(result["resultType"]).toBe(RESULT_TYPE[revision]);
  return answered;
};

const toolsOf = (result: Json | undefined): Json[] => {
  const tools = result?.["tools"];
  if (!Array.isArray(tools)) throw new Error(`no tool list in ${JSON.stringify(result)}`);
  return tools.map(fieldsOf);
};

const call = (name: string, args: Json): Frame => ({
  method: "tools/call",
  params: { name, arguments: args },
});

const LIST: Frame = { method: "tools/list", params: {} };

// The calls that span every machine; every other tool runs on one and takes `device`.
const SPANNING = new Set(["devices", "fleet"]);

const servedSchema = ({ name, input }: ReturnType<typeof op_list>[number]): Json => {
  if (SPANNING.has(name)) return input;
  const properties = isRecord(input["properties"]) ? input["properties"] : {};
  const device = expect.objectContaining({ type: "string", description: expect.any(String) });
  return { ...input, properties: { ...properties, device } };
};

for (const revision of REVISIONS) {
  const label = LABEL[revision];

  test(`${label}: tools/list serves every op that is not internal, its schema with device where it runs on one machine`, async () => {
    const served = op_list().filter((op) => !op.internal);

    const [listed] = await session(revision, [LIST]);

    const tools = toolsOf(listed);
    expect(Object.fromEntries(tools.map((tool) => [tool["name"], tool["inputSchema"]]))).toEqual(
      Object.fromEntries(served.map((op) => [op.name, servedSchema(op)])),
    );
    const names = tools.map((tool) => tool["name"]);
    for (const hidden of ["fleet_local", "thread_receipt", "hello"])
      expect(names).not.toContain(hidden);
  });

  test(`${label}: --read-only serves exactly the ops whose access is read`, async () => {
    const reads = op_list().filter((op) => !op.internal && op.access === "read");

    const [listed] = await session(revision, [LIST], ["--read-only"]);

    const names = toolsOf(listed).map((tool) => String(tool["name"]));
    expect(names.toSorted()).toEqual(reads.map((op) => op.name).toSorted());
  });

  test(`${label}: a thread_list call answers the SDK's list as structuredContent`, async () => {
    ok(await client.thread_create({ harness: "echo", name: "listed" }));

    const [answered] = await session(revision, [call("thread_list", {})]);

    expect(answered).toMatchObject({ isError: false });
    expect(answered?.["structuredContent"]).toEqual(ok(await client.thread_list()));
  });

  test(`${label}: a thread_read of a missing thread is a tool error naming not_found`, async () => {
    const [answered] = await session(revision, [call("thread_read", { thread: "nope" })]);

    expect(answered).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringMatching(/^not_found: /) }],
    });
    expect(answered?.["structuredContent"]).toBeUndefined();
  });
}

// The device argument is read alike under either revision; these run at the legacy one, which the
// official client opens with by default.

test("a device argument runs each tool on that machine: create, send, read, close", async () => {
  const reach = makeReach(rig, "ssh");
  const on = async (name: string, args: Json): Promise<Json> => {
    const [answered] = await session(
      LEGACY,
      [call(name, { device: "far-box", ...args })],
      [],
      reach.env,
    );
    expect(answered).toMatchObject({ isError: false });
    return fieldsOf(answered?.["structuredContent"]);
  };
  try {
    const created = await on("thread_create", { harness: "echo" });
    const thread = String(fieldsOf(created["thread"])["thread"]);
    const sent = await on("thread_send", { thread, message: "second" });
    const read = await on("thread_read", { thread, wait_ms: WAIT_MS });
    const closed = await on("thread_close", { thread });

    expect(created).toMatchObject({ kind: "ok", device: "far-box" });
    expect(ok(await reach.there.thread_read({ thread, all_scope: true })).thread).toMatchObject({
      thread,
    });
    expect(sent).toMatchObject({ kind: "ok", device: "far-box" });
    expect(read).toMatchObject({ device: "far-box", turn: { response: "echo: second" } });
    expect(closed).toMatchObject({ kind: "ok", device: "far-box", closed: true });
  } finally {
    await quietAll(reach.there);
  }
}, 60_000);

test("a device no reach knows is a tool error naming not_found", async () => {
  const reach = makeReach(rig, "ssh");
  const env = { ...reach.env, PATH: unknownHost(reach, "nowhere") };

  const [answered] = await session(LEGACY, [call("thread_list", { device: "nowhere" })], [], env);

  expect(answered).toMatchObject({
    isError: true,
    content: [
      { type: "text", text: expect.stringMatching(/^not_found: No machine is named nowhere\./) },
    ],
  });
});
