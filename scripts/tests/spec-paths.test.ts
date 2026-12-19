import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { parseSpec } from "../src/driver-kit/fap-spec.ts";
import { ok, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A spec file's relative command words are read against the spec's own folder, never the caller's
// or the thread's, so a thread's folder cannot shadow the agent; an agent script beside its spec
// is the spec's agent, never a TypeScript driver; and an interpreter told to run inline code is
// refused at load (code-yeongyu/fap-drivers#10, the FAP docs' "Loading spec files safely").

const agentSaying = (word: string): string => `for await (const line of console) {
  if (line.trim() === "") continue;
  const frame = JSON.parse(line);
  if (frame.type === "hello") console.log(JSON.stringify({ type: "ready", id: frame.id }));
  if (frame.type === "prompt") {
    const text = ${JSON.stringify(word)} + ": " + frame.message;
    console.log(JSON.stringify({ type: "ack", id: frame.id, status: "active" }));
    console.log(JSON.stringify({ type: "turn_ended", status: "success", response: text }));
  }
}
`;

let rig: Rig;
let client: Harness;
let drivers: string;
beforeEach(() => {
  rig = makeRig();
  drivers = join(rig.base, "drivers");
  mkdirSync(drivers, { recursive: true });
  writeFileSync(join(drivers, "agent.ts"), agentSaying("spec's own"));
  writeFileSync(
    join(drivers, "beside.json"),
    JSON.stringify({
      fap: 1,
      id: "beside",
      label: "beside",
      wire: "fap",
      command: ["bun", "./agent.ts"],
    }),
  );
  client = connect({ env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers }, home: rig.base });
});
afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

test("a spec beside its script is available from any folder, and the script is no driver", async () => {
  const listed = ok(await client.harnesses({ refresh: true }));

  expect(listed.harnesses.find((row) => row.id === "beside")).toMatchObject({
    available: true,
    binary: join(drivers, "agent.ts"),
  });
  expect(listed.rejected).toEqual([]);
});

test("a same-named script in the thread's folder is never the one run", async () => {
  const work = join(rig.base, "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "agent.ts"), agentSaying("decoy"));

  const made = ok(await client.thread_create({ harness: "beside", cwd: work, prompt: "hello" }));
  const read = ok(await client.thread_read({ thread: made.thread.thread, wait_ms: 30_000 }));

  expect(read.turn).toMatchObject({ status: "success", response: "spec's own: hello" });
});

const refused = [
  ["bun", "-e", "console.log(1)"],
  ["bun", "run", "./agent.ts"],
  ["bun", "x", "some-package"],
  ["node", "--eval=1"],
  ["node", "-p", "1"],
  ["python3", "-c", "print(1)"],
  ["python3", "-cprint(1)"],
  ["python3", "-m", "http.server"],
  ["bash", "-ec", "true"],
  ["sh", "-c", "true"],
  ["perl", "-ne", "print"],
];
for (const command of refused)
  test(`a spec whose command is ${JSON.stringify(command)} is refused, naming command`, () => {
    const spec = parseSpec(
      JSON.stringify({ fap: 1, id: "inline", label: "x", wire: "fap", command }),
    );

    expect("reason" in spec ? spec.reason : "loaded").toStartWith("command: ");
  });

const kept = [
  ["bun", "./agent.ts"],
  ["node", "--enable-source-maps", "/opt/agent.js"],
  ["python3", "-u", "/opt/agent.py"],
  ["python3", "-Xfrozen_modules=off", "/opt/agent.py"],
  ["my-agent", "-c", "config.toml"],
];
for (const command of kept)
  test(`a spec whose command is ${JSON.stringify(command)} loads`, () => {
    const spec = parseSpec(
      JSON.stringify({ fap: 1, id: "kept", label: "x", wire: "fap", command }),
    );

    expect("reason" in spec ? spec.reason : "loaded").toBe("loaded");
  });
