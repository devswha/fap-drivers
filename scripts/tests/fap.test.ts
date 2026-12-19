import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runConformance, specFactory } from "../conformance.ts";
import { connect, type Harness } from "../sdk.ts";
import { parseSpec, specProblem, type FapSpec } from "../src/driver/fap-spec.ts";
import { ok, quiet, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const FAKE_FAP = join(import.meta.dir, "support", "fake-fap.ts");

const SPEC: FapSpec = {
  fap: 1,
  id: "fap-echo",
  label: "An agent that only speaks FAP",
  wire: "fap",
  command: [FAKE_FAP],
  steer: true,
  resume: true,
};

let rig: Rig;
const clients: Harness[] = [];

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  rig.release();
  await Promise.all(clients.splice(0).map(quietAll));
  rig.dispose();
});

const withSpecs = (files: Readonly<Record<string, unknown>>): Harness => {
  const dir = join(rig.base, "specs");
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
  }
  const client = connect({ env: { ...testEnv(rig), OMO_HARNESS_DRIVERS: dir }, home: rig.base });
  clients.push(client);
  return client;
};

test("an agent that only speaks FAP fails no conformance clause", async () => {
  const specs = join(rig.base, "kit-specs");
  mkdirSync(specs, { recursive: true });
  writeFileSync(join(specs, "fap-echo.json"), JSON.stringify(SPEC));

  const results = await runConformance(specFactory(SPEC), {
    binary: FAKE_FAP,
    state_dir: join(rig.base, "kit"),
    env: { OMO_HARNESS_DRIVERS: specs },
  });

  expect(results.filter((result) => result.verdict === "fail")).toEqual([]);
}, 240_000);

test("a spec file alone makes a harness that answers, takes a second message and closes", async () => {
  const client = withSpecs({ "fap-echo.json": SPEC });

  const listed = ok(await client.harnesses()).harnesses.find((row) => row.id === "fap-echo");
  const { thread } = ok(await client.thread_create({ harness: "fap-echo", prompt: "one" })).thread;
  await quiet(client, thread);
  ok(await client.thread_send({ thread, message: "two" }));
  await quiet(client, thread);
  const read = ok(await client.thread_read({ thread }));
  const closed = ok(await client.thread_close({ thread }));

  expect(listed).toMatchObject({ origin: "external", available: true });
  expect(read.turn).toMatchObject({ turn_id: "t0002", status: "success", response: "fap: two" });
  expect(closed.closed).toBe(true);
}, 60_000);

test.each([
  [{ ...SPEC, command: [] }, "command:"],
  [{ ...SPEC, wire: "smoke-signals" }, "wire:"],
  [{ ...SPEC, fap: 2 }, "fap:"],
  [{ ...SPEC, id: "Bad Id" }, "id:"],
])("a spec missing a sound %# field is refused naming that field", async (spec, field) => {
  const client = withSpecs({ "broken.json": spec });

  const rejected = ok(await client.harnesses()).rejected;

  expect(specProblem(spec)?.startsWith(field)).toBe(true);
  expect(rejected).toEqual([
    expect.objectContaining({ reason: expect.stringContaining(`FAP spec: ${field}`) }),
  ]);
});

test("a spec file that is not JSON is refused as such", () => {
  expect(parseSpec("{ wire: fap")).toMatchObject({ reason: expect.stringContaining("not JSON") });
});
