import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { ok, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A spec's env names none of the host's FAP_* variables, in any case, and its values are redacted
// from what the agent writes to stderr, from a turn's error and from a failed probe's probe_error
// (code-yeongyu/fap-drivers#18, the FAP docs' "Loading spec files safely").

const SECRET = "spec-secret-value-4242";

const AGENT = `for await (const line of console) {
  if (line.trim() === "") continue;
  const frame = JSON.parse(line);
  if (frame.type === "hello") console.log(JSON.stringify({ type: "ready", id: frame.id }));
  if (frame.type === "prompt") {
    const names = Object.keys(process.env).filter((key) => /^fap_/i.test(key)).sort();
    console.error("stderr " + process.env.SPEC_TOKEN);
    console.log(JSON.stringify({ type: "ack", id: frame.id, status: "active" }));
    console.log(JSON.stringify({ type: "assistant", text: "token " + process.env.SPEC_TOKEN }));
    console.log(JSON.stringify({ type: "turn_ended", status: "error", response: JSON.stringify(names), error: "failed with " + process.env.SPEC_TOKEN }));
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
  writeFileSync(join(rig.base, "agent.ts"), AGENT);
  writeFileSync(
    join(rig.base, "ends.ts"),
    `console.error("cannot start with " + process.env.SPEC_TOKEN);\nprocess.exit(1);\n`,
  );
  const env = {
    SPEC_TOKEN: SECRET,
    FAP_EXTRA: "set by the spec",
    fap_thread: "lower case",
    Fap_Model: "mixed",
  };
  writeFileSync(
    join(drivers, "safe.json"),
    JSON.stringify({
      fap: 1,
      id: "safe",
      label: "safe",
      wire: "fap",
      command: ["bun", join(rig.base, "agent.ts")],
      env,
    }),
  );
  writeFileSync(
    join(drivers, "safe-acp.json"),
    JSON.stringify({
      fap: 1,
      id: "safe-acp",
      label: "safe-acp",
      wire: "acp",
      command: ["bun", join(rig.base, "ends.ts")],
      env,
      acp: { versions: [1] },
    }),
  );
  client = connect({ env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers }, home: rig.base });
});
afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

test("the agent gets only the host's own FAP_* names, and the spec's value is in no stored error or stderr", async () => {
  const made = ok(await client.thread_create({ harness: "safe", prompt: "go" }));
  const read = ok(await client.thread_read({ thread: made.thread.thread, wait_ms: 30_000 }));

  const names: unknown = JSON.parse(read.turn?.response ?? "[]");
  expect(names).toEqual(
    expect.arrayContaining(["FAP_THREAD", "FAP_MODEL", "FAP_PRESET", "FAP_VERSION"]),
  );
  expect(names).not.toContain("FAP_EXTRA");
  expect(names).not.toContain("fap_thread");
  expect(names).not.toContain("Fap_Model");
  expect(read.turn?.error).toContain("failed with");
  expect(read.turn?.error).not.toContain(SECRET);
  const turn = read.turn !== undefined && "result_path" in read.turn ? read.turn : undefined;
  const result = readFileSync(turn?.result_path ?? "", "utf8");
  expect(result).toContain("failed with");
  expect(result).not.toContain(`failed with ${SECRET}`);
  const threadDir = join(turn?.result_path ?? "", "..", "..", "..");
  const stderr = readdirSync(threadDir, { recursive: true })
    .map(String)
    .filter((name) => name.includes("stderr"))
    .map((name) => readFileSync(join(threadDir, name), "utf8"))
    .join("");
  expect(stderr).toContain("stderr ");
  expect(stderr).not.toContain(SECRET);
});

test("a failed probe never shows the spec's env value in probe_error", async () => {
  const listed = ok(await client.harnesses({ refresh: true }));
  const row = listed.harnesses.find((each) => each.id === "safe-acp")?.surfaces?.[0];

  expect(row).toMatchObject({ reason: "probe_failed" });
  expect(row?.probe_error).toContain("cannot start with");
  expect(row?.probe_error).not.toContain(SECRET);
});
