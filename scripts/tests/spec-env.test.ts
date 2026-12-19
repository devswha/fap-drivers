import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { expandEnv, parseSpec, type FapSpec } from "../src/driver-kit/fap-spec.ts";
import { ok, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A spec's env values expand a leading `~` and `${NAME}` from this machine's own environment, so
// one spec serves on any machine; a name the machine does not set stays as written, and a value a
// caller hands over is never read, so no caller steers a spec's HOME through it (code-yeongyu/fap-drivers#14).

const spec = (env: Record<string, string>): FapSpec => {
  const parsed = parseSpec(
    JSON.stringify({ fap: 1, id: "envy", label: "envy", wire: "fap", command: ["envy"], env }),
  );
  if ("reason" in parsed) throw new Error(parsed.reason);
  return parsed;
};

test("a leading ~ and ${NAME} expand from the machine's environment, an unset name stays", () => {
  const expanded = expandEnv(
    spec({
      HOME: "~/accounts/work",
      ALONE: "~",
      DATA: "${BASE}/data:${BASE}/more",
      LATER: "${NOT_SET_ANYWHERE}/x",
      INNER: "a~b",
      PLAIN: "$BASE",
    }),
    { HOME: "/home/me", BASE: "/srv" },
  );

  expect(expanded.env).toEqual({
    HOME: "/home/me/accounts/work",
    ALONE: "/home/me",
    DATA: "/srv/data:/srv/more",
    LATER: "${NOT_SET_ANYWHERE}/x",
    INNER: "a~b",
    PLAIN: "$BASE",
  });
});

test("a ~ with no HOME on the machine stays as written", () => {
  expect(expandEnv(spec({ HOME: "~/x" }), {}).env).toEqual({ HOME: "~/x" });
});

const AGENT = `for await (const line of console) {
  if (line.trim() === "") continue;
  const frame = JSON.parse(line);
  if (frame.type === "hello") console.log(JSON.stringify({ type: "ready", id: frame.id }));
  if (frame.type === "prompt") {
    const { SPEC_DATA, SPEC_LATER, SPEC_HANDED } = process.env;
    const text = JSON.stringify({ SPEC_DATA, SPEC_LATER, SPEC_HANDED });
    console.log(JSON.stringify({ type: "ack", id: frame.id, status: "active" }));
    console.log(JSON.stringify({ type: "turn_ended", status: "success", response: text }));
  }
}
`;

let rig: Rig;
let client: Harness;
const saved = process.env["SPEC_TEST_ROOT"];
beforeEach(() => {
  rig = makeRig();
  const drivers = join(rig.base, "drivers");
  mkdirSync(drivers, { recursive: true });
  writeFileSync(join(rig.base, "agent.ts"), AGENT);
  writeFileSync(
    join(drivers, "envy.json"),
    JSON.stringify({
      fap: 1,
      id: "envy",
      label: "envy",
      wire: "fap",
      command: ["bun", join(rig.base, "agent.ts")],
      env: {
        SPEC_DATA: "${SPEC_TEST_ROOT}/data",
        SPEC_LATER: "${SPEC_NOT_SET}/x",
        SPEC_HANDED: "${SPEC_HANDED_BY_CALLER}",
      },
    }),
  );
  process.env["SPEC_TEST_ROOT"] = "/srv/machine";
  client = connect({
    env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers, SPEC_HANDED_BY_CALLER: "/caller/home" },
    home: rig.base,
  });
});
afterEach(async () => {
  await quietAll(client);
  if (saved === undefined) delete process.env["SPEC_TEST_ROOT"];
  else process.env["SPEC_TEST_ROOT"] = saved;
  rig.dispose();
});

test("the agent gets the machine's value, the unset name as written, and no caller's value", async () => {
  const made = ok(await client.thread_create({ harness: "envy", prompt: "env" }));
  const read = ok(await client.thread_read({ thread: made.thread.thread, wait_ms: 30_000 }));

  expect(read.turn).toMatchObject({ status: "success" });
  expect(JSON.parse(read.turn?.response ?? "{}")).toEqual({
    SPEC_DATA: "/srv/machine/data",
    SPEC_LATER: "${SPEC_NOT_SET}/x",
    SPEC_HANDED: "${SPEC_HANDED_BY_CALLER}",
  });
});
