import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { HIDDEN } from "../src/core/redaction/redact.ts";
import { ok, quiet, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { everyFile, NAME, recoverable } from "./support/two-turns.ts";

// A driver hook runs with the values the caller handed over, and its error goes back to that
// caller: what a hook's error says of a handed value reaches the caller masked, in the refusal
// the call answers with (reconfigure; a fork whose copy was asked for and not confirmed).

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.release();
  rig.dispose();
});

const VALUE = "synthetic-hook-value-8d0";
const SUPPORT = join(import.meta.dir, "support");

const writeDriver = (file: string, lines: readonly string[]): void => {
  const drivers = testEnv(rig)["FAP_DRIVERS_PATH"] ?? "";
  writeFileSync(join(drivers, file), `${lines.join("\n")}\n`);
};

const clients = () => ({
  plain: connect({ env: testEnv(rig), home: rig.base }),
  handed: connect({ env: { ...testEnv(rig), [NAME]: VALUE }, home: rig.base }),
});

test("a reconfigure hook's error that quotes a handed value is answered masked", async () => {
  writeDriver("leaky.ts", [
    `import { driver as echo } from ${JSON.stringify(join(SUPPORT, "echo-driver.ts"))};`,
    "export const driver = (kit) => ({",
    "  ...echo(kit),",
    "  id: 'leaky',",
    `  reconfigure: async (_thread, _change, host) => { throw new Error(\`no switch for \${host.env.${NAME}}\`); },`,
    "});",
  ]);
  const { plain, handed } = clients();
  const { thread } = ok(await plain.thread_create({ harness: "leaky", prompt: "hello" })).thread;
  await quiet(plain, thread);

  const refused = await handed.thread_set_model({ thread, model: "m2" });

  expect(refused).toMatchObject({ kind: "error", error: { code: "unsupported" } });
  expect(JSON.stringify(refused)).toContain(`no switch for ${HIDDEN}`);
  expect(recoverable(JSON.stringify(refused), VALUE)).toBe(false);
  expect(recoverable(everyFile(join(rig.base, "state")), VALUE)).toBe(false);
}, 60_000);

// What a hook rejects with is the hook's, whatever its shape: it reaches the caller only as a new
// error with a name and a masked message, and none of its own fields.
const SHAPES = {
  string: "said",
  array: "[401, said]",
  object: "({ status: said, message: said })",
  nested: "({ details: { [value]: 'denied', list: [{ deep: said }] } })",
  tagged: "({ kind: said, status: value })",
} as const;

test("a reconfigure hook that rejects with anything but an Error is answered as a new error with only a masked message", async () => {
  writeDriver("leaky-data.ts", [
    `import { driver as echo } from ${JSON.stringify(join(SUPPORT, "echo-driver.ts"))};`,
    "export const driver = (kit) => ({",
    "  ...echo(kit),",
    "  id: 'leaky-data',",
    "  reconfigure: async (_thread, change, host) => {",
    `    const value = host.env.${NAME};`,
    "    const said = `refused for ${value}`;",
    ...Object.entries(SHAPES).map(
      ([model, thrown]) => `    if (change.model === '${model}') throw ${thrown};`,
    ),
    "  },",
    "});",
  ]);
  const { plain, handed } = clients();
  const { thread } = ok(
    await plain.thread_create({ harness: "leaky-data", prompt: "hello" }),
  ).thread;
  await quiet(plain, thread);
  const own = new Set([...Object.getOwnPropertyNames(new Error("x")), "name"]);

  for (const model of Object.keys(SHAPES)) {
    const thrown: unknown = await handed
      .thread_set_model({ thread, model })
      .catch((error: unknown) => error);

    if (!(thrown instanceof Error)) throw new Error(`${model}: not an Error: ${String(thrown)}`);
    const fields = Object.getOwnPropertyNames(thrown).filter((field) => !own.has(field));
    expect({ model, fields, masked: thrown.message.includes(HIDDEN) }).toEqual({
      model,
      fields: [],
      masked: true,
    });
    expect(recoverable(`${thrown.name}\n${thrown.message}\n${thrown.stack ?? ""}`, VALUE)).toBe(
      false,
    );
  }
}, 60_000);

test("a hook rejecting with a record whose nested bigint is a handed value is answered without its digits", async () => {
  const digits = "8264019375512094716";
  writeDriver("leaky-bigint.ts", [
    `import { driver as echo } from ${JSON.stringify(join(SUPPORT, "echo-driver.ts"))};`,
    "export const driver = (kit) => ({",
    "  ...echo(kit),",
    "  id: 'leaky-bigint',",
    `  reconfigure: async (_thread, _change, host) => { throw { details: { id: BigInt(host.env.${NAME}) } }; },`,
    "});",
  ]);
  const plain = connect({ env: testEnv(rig), home: rig.base });
  const handed = connect({ env: { ...testEnv(rig), [NAME]: digits }, home: rig.base });
  const { thread } = ok(
    await plain.thread_create({ harness: "leaky-bigint", prompt: "hello" }),
  ).thread;
  await quiet(plain, thread);

  const thrown: unknown = await handed
    .thread_set_model({ thread, model: "m2" })
    .catch((error: unknown) => error);

  if (!(thrown instanceof Error)) throw new Error(`not an Error: ${Bun.inspect(thrown)}`);
  const own = new Set([...Object.getOwnPropertyNames(new Error("x")), "name"]);
  expect(Object.getOwnPropertyNames(thrown).filter((field) => !own.has(field))).toEqual([]);
  expect(Bun.inspect(thrown)).not.toContain(digits);
}, 60_000);

// A rejection that cannot even be read (a getter, a toJSON or a proxy that throws when looked at)
// is answered with a fixed error that says nothing of it: never what reading it threw.
const UNREADABLE = {
  getter: "({ get status() { throw new Error(`getter for ${value}`); } })",
  tojson: "({ toJSON() { throw new RangeError(`cannot format ${value}`); } })",
  proxy:
    "new Proxy({}, { get() { throw new Error(`trap for ${value}`); }, ownKeys() { throw new Error(`keys for ${value}`); } })",
} as const;

test("a hook rejecting with a value that throws when read is answered with a fixed error, never what it threw", async () => {
  writeDriver("leaky-unreadable.ts", [
    `import { driver as echo } from ${JSON.stringify(join(SUPPORT, "echo-driver.ts"))};`,
    "export const driver = (kit) => ({",
    "  ...echo(kit),",
    "  id: 'leaky-unreadable',",
    "  reconfigure: async (_thread, change, host) => {",
    `    const value = host.env.${NAME};`,
    ...Object.entries(UNREADABLE).map(
      ([model, thrown]) => `    if (change.model === '${model}') throw ${thrown};`,
    ),
    "  },",
    "});",
  ]);
  const { plain, handed } = clients();
  const { thread } = ok(
    await plain.thread_create({ harness: "leaky-unreadable", prompt: "hello" }),
  ).thread;
  await quiet(plain, thread);
  const own = new Set([...Object.getOwnPropertyNames(new Error("x")), "name"]);
  const answers = new Set<string>();

  for (const model of Object.keys(UNREADABLE)) {
    const thrown: unknown = await handed
      .thread_set_model({ thread, model })
      .catch((error: unknown) => error);

    if (!(thrown instanceof Error)) throw new Error(`${model}: not an Error`);
    expect({ model, type: thrown.constructor.name, name: thrown.name }).toEqual({
      model,
      type: "Error",
      name: "HookRejection",
    });
    expect(Object.getOwnPropertyNames(thrown).filter((field) => !own.has(field))).toEqual([]);
    expect(recoverable(`${thrown.message}\n${thrown.stack ?? ""}`, VALUE)).toBe(false);
    answers.add(thrown.message);
  }
  expect(answers.size).toBe(1);
}, 60_000);

// An Error whose message cannot be read is read only inside the boundary, whichever hook threw it.
const GETTER_ERROR =
  "Object.defineProperty(new Error('x'), 'message', { get() { throw new Error(`getter for ${value}`); } })";

test("a reconfigure or fork hook whose error's message throws when read is answered with the fixed error", async () => {
  writeDriver("leaky-getter.ts", [
    `import { driver as echo } from ${JSON.stringify(join(SUPPORT, "echo-surfaces.ts"))};`,
    "export const driver = (kit) => {",
    "  const made = echo(kit);",
    `  const fail = (env) => { const value = env.${NAME}; throw ${GETTER_ERROR}; };`,
    "  const fork = async (source) => fail(source.env);",
    "  const reconfigure = async (_t, _c, host) => fail(host.env);",
    "  const surfaces = made.surfaces.map((s) => (s.id === 'live' ? { ...s, fork, reconfigure, capabilities: { ...s.capabilities, live_reconfigure: false } } : s));",
    "  return { ...made, id: 'leaky-getter', surfaces, reconfigure };",
    "};",
  ]);
  const { plain, handed } = clients();
  const { thread } = ok(
    await plain.thread_create({ harness: "leaky-getter", prompt: "hello" }),
  ).thread;
  await quiet(plain, thread);

  const answers = [
    await handed.thread_set_model({ thread, model: "m2" }).catch((error: unknown) => error),
    await handed
      .thread_create({ harness: "leaky-getter", fork_from: thread })
      .catch((error: unknown) => error),
  ];

  for (const [index, thrown] of answers.entries()) {
    expect({ index, name: thrown instanceof Error ? thrown.name : Bun.inspect(thrown) }).toEqual({
      index,
      name: "HookRejection",
    });
    expect(recoverable(Bun.inspect(thrown), VALUE)).toBe(false);
  }
}, 60_000);

test("a hook throwing the SDK's own refusal whose details throw when read is answered with the fixed error", async () => {
  const result = JSON.stringify(
    join(SUPPORT, "..", "..", "src", "core", "primitives", "result.ts"),
  );
  writeDriver("leaky-refusal.ts", [
    `import { driver as echo } from ${JSON.stringify(join(SUPPORT, "echo-driver.ts"))};`,
    `import { Refusal } from ${result};`,
    "export const driver = (kit) => ({",
    "  ...echo(kit),",
    "  id: 'leaky-refusal',",
    "  reconfigure: async () => {",
    "    const refusal = new Refusal('unsupported', 'refused');",
    "    Object.defineProperty(refusal.body, 'details', { enumerable: true, get() { throw new RangeError('diagnostic unavailable'); } });",
    "    throw refusal;",
    "  },",
    "});",
  ]);
  const { plain, handed } = clients();
  const { thread } = ok(
    await plain.thread_create({ harness: "leaky-refusal", prompt: "hello" }),
  ).thread;
  await quiet(plain, thread);

  const thrown: unknown = await handed
    .thread_set_model({ thread, model: "m2" })
    .catch((error: unknown) => error);

  expect(thrown instanceof Error ? thrown.name : Bun.inspect(thrown)).toBe("HookRejection");
}, 60_000);

// The SDK's own refusal thrown by a hook, and the reference a fork returns, are read and
// converted before a key keeps them or a fork wraps them: diagnostics that throw when read
// (directly, nested, or from a getter that is not enumerable) and a reference whose id throws
// give the fixed error, keyed or not.
const SHAPES_READ = ["direct", "nested", "hidden"] as const;

test("set_model and fork, keyed or not, answer the fixed error when what the hook gave throws when read", async () => {
  const result = JSON.stringify(
    join(SUPPORT, "..", "..", "src", "core", "primitives", "result.ts"),
  );
  writeDriver("leaky-diagnostics.ts", [
    `import { driver as echo } from ${JSON.stringify(join(SUPPORT, "echo-surfaces.ts"))};`,
    `import { Refusal } from ${result};`,
    "const fail = () => { throw new RangeError('diagnostic unavailable'); };",
    "const refusal = (shape) => {",
    "  const made = new Refusal('unsupported', 'refused');",
    "  if (shape === 'direct') Object.defineProperty(made.body, 'details', { enumerable: true, get: fail });",
    "  if (shape === 'hidden') Object.defineProperty(made.body, 'details', { enumerable: false, get: fail });",
    "  if (shape === 'nested') Object.defineProperty(made.body, 'details', { enumerable: true, value: { inner: { get id() { return fail(); } } } });",
    "  return made;",
    "};",
    "export const driver = (kit) => {",
    "  const made = echo(kit);",
    "  const fork = async (source) => {",
    "    if (source.model === 'ref') return { get id() { return fail(); } };",
    "    throw refusal(source.model);",
    "  };",
    "  const reconfigure = async (_thread, change) => { throw refusal(change.model); };",
    "  const surfaces = made.surfaces.map((s) => (s.id === 'live' ? { ...s, fork, reconfigure, capabilities: { ...s.capabilities, live_reconfigure: false } } : s));",
    "  return { ...made, id: 'leaky-diagnostics', surfaces, reconfigure };",
    "};",
  ]);
  const { plain, handed } = clients();
  const answers: Record<string, string> = {};
  const threads: Record<string, string> = {};
  const nameOf = (thrown: unknown): string =>
    thrown instanceof Error ? thrown.name : Bun.inspect(thrown);
  for (const shape of [...SHAPES_READ, "ref"]) {
    const { thread } = ok(
      await plain.thread_create({ harness: "leaky-diagnostics", prompt: "hello", model: shape }),
    ).thread;
    threads[shape] = thread;
    await quiet(plain, thread);
    if (shape !== "ref") {
      answers[`set_model ${shape}`] = nameOf(
        await handed.thread_set_model({ thread, model: shape }).catch((error: unknown) => error),
      );
      answers[`keyed set_model ${shape}`] = nameOf(
        await handed
          .thread_set_model({ thread, model: shape, idempotency_key: `k-${shape}` })
          .catch((error: unknown) => error),
      );
    }
    answers[`fork ${shape}`] = nameOf(
      await handed
        .thread_create({ harness: "leaky-diagnostics", fork_from: thread })
        .catch((error: unknown) => error),
    );
    answers[`keyed fork ${shape}`] = nameOf(
      await handed
        .thread_create({
          harness: "leaky-diagnostics",
          fork_from: thread,
          idempotency_key: `f-${shape}`,
        })
        .catch((error: unknown) => error),
    );
  }

  expect(answers).toEqual(
    Object.fromEntries(Object.keys(answers).map((key) => [key, "HookRejection"])),
  );
  expect(Object.keys(answers)).toHaveLength(14);
  // The fork may have made its copy: its key stays marked, and a retry under it copies nothing.
  expect(
    await handed.thread_create({
      harness: "leaky-diagnostics",
      fork_from: threads["direct"] ?? "",
      idempotency_key: "f-direct",
    }),
  ).toMatchObject({ kind: "error", error: { details: { reason: "fork_indeterminate" } } });
}, 60_000);

test("a fork hook's error that quotes a handed value is answered masked", async () => {
  writeDriver("leaky-fork.ts", [
    `import { driver as echo } from ${JSON.stringify(join(SUPPORT, "echo-surfaces.ts"))};`,
    "export const driver = (kit) => {",
    "  const made = echo(kit);",
    "  const fork = async (source) => { throw new Error(`no copy for ${source.env." +
      NAME +
      "}`); };",
    "  const surfaces = made.surfaces.map((s) => (s.id === 'live' ? { ...s, fork } : s));",
    "  return { ...made, id: 'leaky-fork', surfaces };",
    "};",
  ]);
  const { plain, handed } = clients();
  const { thread } = ok(await plain.thread_create({ harness: "leaky-fork" })).thread;

  const refused = await handed.thread_create({ harness: "leaky-fork", fork_from: thread });

  expect(refused).toMatchObject({
    kind: "error",
    error: { details: { reason: "fork_indeterminate" } },
  });
  expect(JSON.stringify(refused)).toContain(`no copy for ${HIDDEN}`);
  expect(recoverable(JSON.stringify(refused), VALUE)).toBe(false);
  expect(recoverable(everyFile(join(rig.base, "state")), VALUE)).toBe(false);
}, 60_000);
