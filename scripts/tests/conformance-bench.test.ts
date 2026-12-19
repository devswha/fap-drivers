import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { driverFolder } from "../conformance.ts";
import { startServer } from "../src/conformance/bench-server.ts";
import { gone, openBench } from "../src/conformance/bench.ts";
import { KIT_ENV } from "../src/conformance/protocol.ts";

// What the kit counts as a harness left running when a clause ends.

const ECHO = join(import.meta.dir, "support", "echo-driver.ts");
const FAKE = join(import.meta.dir, "support", "fake-echo.ts");

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-bench-test-"));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

test("a launch an in-process harness recorded names no harness process left running", async () => {
  const bench = openBench(base, "echo", {
    binary: FAKE,
    state_dir: base,
    env: { FAP_DRIVERS_PATH: driverFolder(ECHO, "driver", join(base, "drivers")) },
  });
  const record = join(base, "facts.ndjson");
  const launch = { kind: "launch", argv: ["send"], env_keys: [KIT_ENV.record], session_env: [] };
  // The pid of a process that lives through close: an in-process harness's launch names the
  // runner it answered in, which may still be on its way out when the clause ends.
  appendFileSync(record, `${JSON.stringify({ pid: process.pid, ...launch, in_process: true })}\n`);

  expect(await bench.close()).toBeUndefined();
  appendFileSync(record, `${JSON.stringify({ pid: process.pid, ...launch })}\n`);
  expect(await bench.close()).toBe(`left harness processes running: ${process.pid}`);
});

test("a fact the harness is still appending is read once its line ends, never parsed cut short", async () => {
  const bench = openBench(base, "echo", { binary: FAKE, state_dir: base });
  const record = join(base, "facts.ndjson");
  const line = `${JSON.stringify({ pid: process.pid, kind: "stdin", text: '{"method":"session/cancel"}' })}\n`;
  // The writer held between two writes of one line, as a reader racing an append can see it.
  const cut = line.indexOf("session/cancel");
  appendFileSync(record, line);
  appendFileSync(record, line.slice(0, cut));

  expect(bench.facts()).toHaveLength(1);
  appendFileSync(record, line.slice(cut));
  expect(bench.facts()).toHaveLength(2);
  expect(await bench.close()).toBeUndefined();
});

const server = {
  argv: [
    process.execPath,
    "-e",
    `Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
     await Bun.write(process.argv.at(-1), "ready");`,
    "{home}/ready",
  ],
  ready: "{home}/ready",
};

for (const failure of ["release", "facts"]) {
  test(`bench close reaps the server even when ${failure} fails`, async () => {
    const bench = openBench(base, "echo", { binary: FAKE, state_dir: base, server });
    const release = join(base, "release");
    const facts = join(base, "facts.ndjson");
    try {
      await bench.serving;
      if (failure === "release") mkdirSync(release);
      else appendFileSync(facts, "{broken\n");
      await expect(bench.close()).rejects.toThrow(failure === "release" ? /EISDIR/ : SyntaxError);
      expect(existsSync(bench.server_home ?? "")).toBe(false);
      expect(await gone(bench.server_pid ?? 0)).toBe(true);
    } finally {
      rmSync(release, { recursive: true, force: true });
      rmSync(facts, { force: true });
      await bench.close();
    }
  });
}

test("all stops share one server shutdown, including after exit", async () => {
  const child = startServer(base, server, {});
  try {
    await child.serving;
    const first = child.stop();
    const second = child.stop();
    await Promise.all([first, second]);
    expect(second).toBe(first);
    expect(child.stop()).toBe(first);
  } finally {
    await child.stop();
  }
});

const listening = (name: string) => {
  const root = join(base, name);
  const dynamic = {
    ready: "{home}/address",
    readyEnv: "KIT_TEST_ADDRESS",
    argv: [
      process.execPath,
      "-e",
      `import { renameSync, writeFileSync } from "node:fs";
       const file = process.argv.at(-1);
       const listener = Bun.serve({ hostname: "127.0.0.1", port: 0,
         fetch: () => new Response(String(process.pid)) });
       writeFileSync(file + ".tmp", process.argv.at(-2) === "empty" ? " " : listener.url.href);
       renameSync(file + ".tmp", file);`,
      name,
      "{home}/address",
    ],
  };
  return openBench(root, "echo", { binary: FAKE, state_dir: root, server: dynamic });
};

test("concurrent benches bind only their own server address before serving resolves", async () => {
  const benches = [listening("first"), listening("second")];
  try {
    for (const bench of benches) expect(() => bench.client).toThrow("await bench.serving");
    await Promise.all(benches.map((bench) => bench.serving));
    for (const bench of benches) {
      const url = bench.client.settings.env["KIT_TEST_ADDRESS"];
      if (url === undefined) throw new Error("missing bench address");
      expect(await (await fetch(url)).text()).toBe(String(bench.server_pid));
    }
  } finally {
    await Promise.all(benches.map((bench) => bench.close()));
  }
});

test("an empty ready value rejects startup without stranding the server", async () => {
  const bench = listening("empty");
  try {
    await expect(bench.serving).rejects.toThrow("KIT_TEST_ADDRESS");
  } finally {
    await bench.close();
  }
  expect(await gone(bench.server_pid ?? 0)).toBe(true);
  expect(existsSync(bench.server_home ?? "")).toBe(false);
});
