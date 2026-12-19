import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { now, waitForFile, writeJson } from "../src/core/files.ts";
import { fingerprint } from "../src/core/idempotency.ts";
import { TurnId } from "../src/core/ids.ts";
import { listSlots, reserveSlot, turnFiles } from "../src/core/slots.ts";
import { kit } from "../src/driver/kit.ts";
import { driver as agyAcpDriver } from "../src/drivers/agy-acp.ts";
import { acpDriver } from "../src/driver/acp.ts";
import { parseSpec } from "../src/driver/fap-spec.ts";
import { driver as agyDriver } from "../src/drivers/agy.ts";
import { driver as claudeDriver } from "../src/drivers/claude.ts";
import { driver as codexDriver } from "../src/drivers/codex.ts";
import { driver as omoDriver } from "../src/drivers/omo.ts";
import { driver as omoCompatibleDriver } from "../src/drivers/omo-compatible.ts";
import { driver as ompDriver } from "../src/drivers/omp.ts";
import { driver as t3codeDriver } from "../src/drivers/t3code.ts";
import { clientFor, ok, quiet, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { driver as echo } from "./support/echo-driver.ts";
import { makeRig, type Rig } from "./support/rig.ts";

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

const hold = (): void => {
  rig.hold();
  client = clientFor(rig);
};

const threadDir = (thread: string): string => join(rig.base, "state", "threads", thread);

const codeOf = (result: { readonly kind: string; readonly error?: { readonly code: string } }) =>
  result.error?.code ?? result.kind;

test("a create with a prompt returns a receipt whose result file appears", async () => {
  const created = ok(await client.thread_create({ harness: "echo", prompt: "hi" }));

  const path = created.prompt?.result_path ?? "";

  expect(created.prompt).toMatchObject({ turn_id: "t0001", delivery: "new_turn" });
  expect(await waitForFile(path, WAIT_MS)).toBe(true);
});

test("a read that waits returns the turn's response", async () => {
  const { thread } = ok(await client.thread_create({ harness: "echo", prompt: "hi" })).thread;

  const read = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));

  expect(read.turn).toMatchObject({ status: "success", response: "echo: hi" });
});

test("a second send while a turn runs is queued as a follow_up", async () => {
  hold();
  const { thread } = ok(await client.thread_create({ harness: "echo", prompt: "a" })).thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const sent = ok(await client.thread_send({ thread, message: "b" }));

  expect(sent).toMatchObject({ turn_id: "t0002", delivery: "follow_up" });
});

test("a turn runs on the binary the creating caller named in bins", async () => {
  const binary = join(import.meta.dir, "support", "fake-echo.ts");
  client = connect({ env: testEnv(rig), home: rig.base, bins: { unlocated: binary } });
  const { thread } = ok(await client.thread_create({ harness: "unlocated", prompt: "hi" })).thread;

  const read = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));

  expect(read.turn).toMatchObject({ status: "success", response: "echo: hi" });
});

test("a relay thread stores the device its prepare resolved and opens with it", async () => {
  const { thread } = ok(
    await client.device("box").thread_create({ harness: "relayed", prompt: "hi" }),
  ).thread;
  await quiet(client, thread);

  const stored: unknown = JSON.parse(readFileSync(join(threadDir(thread), "thread.json"), "utf8"));
  const argv = rig.fake().find((line) => line.kind === "launch")?.argv ?? [];

  expect(stored).toMatchObject({ device: "id-box" });
  expect(argv.join(" ")).toContain("--device id-box");
});

test("a steer to a print harness is unsupported", async () => {
  const { thread } = ok(await client.thread_create({ harness: "echo" })).thread;

  const sent = await client.thread_send({ thread, message: "turn left", delivery: "steer" });

  expect(sent).toMatchObject({
    kind: "error",
    error: { code: "unsupported", details: { reason: "steer_unsupported" } },
  });
});

test("a create hands over no skill that starts harness children itself", async () => {
  for (const name of ["alpha", "omo-harness", "omo-agy"]) {
    const skill = join(rig.base, "skills", name);
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), `---\nname: ${name}\ndescription: d.\n---\n`);
  }

  const created = ok(await client.thread_create({ harness: "echo" }));
  const refused = await client.thread_create({
    harness: "echo",
    prompt: "go",
    skills: ["omo-harness"],
  });

  expect(created.thread.handed_skills).toBe(1);
  expect(refused).toMatchObject({
    kind: "error",
    error: { code: "invalid_arguments", details: { handed_over: ["alpha"] } },
  });
});

// A creator that died after building its thread but before writing the index left the key only
// in the thread record.
const dropIndex = () =>
  rmSync(join(client.settings.stateDir, "idempotency"), { recursive: true, force: true });

test("a keyed create whose index entry never landed is found by its thread record", async () => {
  const params = { harness: "echo", name: "once", prompt: "a", idempotency_key: "k9" };
  const first = ok(await client.thread_create(params));
  await quiet(client, first.thread.thread);
  dropIndex();

  const again = ok(await client.thread_create(params));

  expect(again.thread.thread).toBe(first.thread.thread);
  expect(again.prompt?.turn_id).toBe(TurnId("t0001"));
  expect(ok(await client.thread_list()).threads).toHaveLength(1);
}, 60_000);

test("a retry under a dead creator's key with other arguments is a conflict", async () => {
  ok(await client.thread_create({ harness: "echo", name: "one", idempotency_key: "k8" }));
  dropIndex();

  const retried = await client.thread_create({
    harness: "echo",
    name: "two",
    idempotency_key: "k8",
  });

  expect(retried.kind === "error" ? retried.error.code : retried.kind).toBe("idempotency_conflict");
  expect(ok(await client.thread_list()).threads).toHaveLength(1);
});

test("two sends with one key in flight at once place one turn and answer it twice", async () => {
  const { thread } = ok(await client.thread_create({ harness: "echo", prompt: "a" })).thread;
  await quiet(client, thread);
  const params = { thread, message: "b", idempotency_key: "k7" };

  const [one, two] = await Promise.all([client.thread_send(params), client.thread_send(params)]);
  await quiet(client, thread);

  const turnOf = (sent: unknown) => Reflect.get(Object(sent), "turn_id");
  expect([turnOf(ok(one)), turnOf(ok(two))]).toEqual(["t0002", "t0002"]);
  expect(await listSlots(threadDir(thread))).toEqual([TurnId("t0001"), TurnId("t0002")]);
}, 60_000);

test("two creates with one key in flight at once build one thread", async () => {
  const params = { harness: "echo", name: "once", idempotency_key: "k6" };

  const [one, two] = await Promise.all([
    client.thread_create(params),
    client.thread_create(params),
  ]);

  expect(ok(one).thread.thread).toBe(ok(two).thread.thread);
  expect(ok(await client.thread_list()).threads).toHaveLength(1);
});

test("an idempotent create returns the first thread", async () => {
  const params = { harness: "echo", name: "once", idempotency_key: "k1" };
  const first = ok(await client.thread_create(params)).thread.thread;

  const again = ok(await client.thread_create(params)).thread.thread;

  expect(again).toBe(first);
  expect(ok(await client.thread_list()).threads).toHaveLength(1);
});

test("a keyed send publishes its idempotency key inside its turn's request", async () => {
  const { thread } = ok(await client.thread_create({ harness: "echo", prompt: "a" })).thread;
  await quiet(client, thread);

  const sent = ok(await client.thread_send({ thread, message: "b", idempotency_key: "k1" }));
  const request: unknown = JSON.parse(
    readFileSync(turnFiles(threadDir(thread), TurnId("t0002")).request, "utf8"),
  );

  expect(sent).toMatchObject({ turn_id: "t0002", delivery: "new_turn" });
  expect(Reflect.get(Object(request), "idempotency_key")).toBe("k1");
}, 60_000);

// A sender that died right after publishing its request: its key and fingerprint travelled
// inside it, and the idempotency index was never written.
const publishDead = async (
  dir: string,
  params: { thread: string; message: string; idempotency_key: string },
) => {
  // A real sender reserves its slot first; the request is written into it.
  expect(await reserveSlot(dir)).toBe(TurnId("t0001"));
  await writeJson(turnFiles(dir, TurnId("t0001")).request, {
    turn_id: "t0001",
    message: params.message,
    model: "m1",
    created_at: now(),
    idempotency_key: params.idempotency_key,
    idempotency_fingerprint: fingerprint({
      op: "thread_send",
      key: params.idempotency_key,
      params,
    }),
  });
};

test("a keyed send whose index entry never landed is found by its published request", async () => {
  const { thread } = ok(await client.thread_create({ harness: "echo" })).thread;
  const dir = threadDir(thread);
  const params = { thread, message: "once", idempotency_key: "k1" };
  await publishDead(dir, params);

  const sent = ok(await client.thread_send(params));
  await quiet(client, thread);
  const read = ok(await client.thread_read({ thread }));

  expect(sent).toMatchObject({ turn_id: "t0001", delivery: "new_turn" });
  expect(await listSlots(dir)).toEqual([TurnId("t0001")]);
  // The dead sender never started a runner, so the retry that found its turn has to.
  expect(read.turn).toMatchObject({ turn_id: "t0001", status: "success", response: "echo: once" });
});

test("a retry under a dead sender's key with other arguments is a conflict, not its turn", async () => {
  const { thread } = ok(await client.thread_create({ harness: "echo" })).thread;
  await publishDead(threadDir(thread), { thread, message: "A", idempotency_key: "k1" });

  const retried = await client.thread_send({ thread, message: "B", idempotency_key: "k1" });

  expect(retried.kind === "error" ? retried.error.code : retried.kind).toBe("idempotency_conflict");
  expect(await listSlots(threadDir(thread))).toEqual([TurnId("t0001")]);
});

test("a send with a stale expected_turn_id queues nothing", async () => {
  const { thread } = ok(await client.thread_create({ harness: "echo", prompt: "a" })).thread;
  await quiet(client, thread);

  const sent = await client.thread_send({ thread, message: "b", expected_turn_id: "t0001" });

  expect(sent).toMatchObject({
    kind: "error",
    error: { code: "expected_turn_mismatch", details: { current_turn_id: null } },
  });
  expect(await listSlots(threadDir(thread))).toEqual([TurnId("t0001")]);
});

test("a create with fork_from is unsupported and starts no thread", async () => {
  const created = await client.thread_create({ harness: "echo", prompt: "a", fork_from: "x" });

  expect(codeOf(created)).toBe("unsupported");
  expect(existsSync(join(rig.base, "state", "threads"))).toBe(false);
});

test("rename, set_model and set_reasoning show in the next list row and the next launch", async () => {
  const { thread } = ok(await client.thread_create({ harness: "echo", name: "before" })).thread;

  ok(await client.thread_rename({ thread, name: "after" }));
  ok(await client.thread_set_model({ thread: "after", model: "m2" }));
  ok(await client.thread_set_reasoning({ thread: "after", level: "high" }));
  ok(await client.thread_send({ thread, message: "go" }));
  await quiet(client, thread);

  const [row] = ok(await client.thread_list()).threads;
  const argv = rig.fake().find((line) => line.kind === "launch")?.argv ?? [];
  const flag = (name: string) => argv[argv.indexOf(name) + 1];
  expect(row).toMatchObject({ name: "after", model: "m2", reasoning: "high" });
  expect([flag("--model"), flag("--reasoning")]).toEqual(["m2", "high"]);
});

test("events until idle yields the turn's start, answer and end, then idle, in seq order", async () => {
  hold();
  const { thread } = ok(await client.thread_create({ harness: "echo", prompt: "a" })).thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  const stream = client.events({ thread, until_idle: true });
  const first = await stream.next();

  rig.release();
  const events = [first.value];
  for await (const event of stream) events.push(event);

  const seqs = events.map((event) => (event !== undefined && "seq" in event ? event.seq : 0));
  expect(events.map((event) => event?.kind)).toEqual([
    "turn_started",
    "assistant",
    "turn_ended",
    "idle",
  ]);
  expect(seqs.slice(0, 3)).toEqual([...seqs.slice(0, 3)].sort((a, b) => a - b));
});

test("harnesses lists the echo driver with its capabilities", async () => {
  const { harnesses } = ok(await client.harnesses());

  expect(harnesses.find((row) => row.id === "echo")).toMatchObject({
    capabilities: echo(kit).capabilities,
    available: true,
  });
});

test("harnesses lists exactly the eight built-in drivers with their capabilities", async () => {
  const none = join(rig.base, "no-drivers");
  mkdirSync(none, { recursive: true });
  const local = connect({
    env: { ...testEnv(rig), OMO_HARNESS_DRIVERS: none },
    home: rig.base,
  });

  const { harnesses } = ok(await local.harnesses());

  const builtins = [
    agyDriver,
    agyAcpDriver,
    claudeDriver,
    codexDriver,
    omoDriver,
    omoCompatibleDriver,
    ompDriver,
    t3codeDriver,
    (made: typeof kit) => {
      const spec = parseSpec(
        readFileSync(join(import.meta.dir, "../src/drivers/claude-acp.json"), "utf8"),
      );
      if ("reason" in spec) throw new Error(spec.reason);
      return acpDriver(spec, made);
    },
  ].map((factory) => factory(kit));
  expect(harnesses.map((row) => row.id).sort()).toEqual(builtins.map((made) => made.id).sort());
  for (const made of builtins) {
    // A row shows the surface a create would run. For an ACP agent with no surface available that
    // is its first, acp-v1, whose content is narrower than the v2 the driver's ceiling includes.
    const shown = made.id === "claude-acp" ? made.surfaces?.[0]?.capabilities : made.capabilities;
    expect(harnesses.find((row) => row.id === made.id)).toMatchObject({ capabilities: shown });
  }
});

test("models lists a listed driver's models and refuses a free one", async () => {
  const listed = ok(await client.models({ harness: "listed" }));

  const free = await client.models({ harness: "echo" });

  expect(listed.models).toEqual([{ id: "m1" }, { id: "m2" }]);
  expect(codeOf(free)).toBe("unsupported");
});
