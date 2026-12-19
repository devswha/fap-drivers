import { expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { systemClock, type Clock } from "../src/core/primitives/clock.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { retryHcExec } from "../src/device/hc-exec-retry.ts";
import { runScript, type Output, type RemoteCommand } from "../src/device/reach.ts";
import { execLink } from "../src/link/exec.ts";
import { reachLost } from "../src/link/outcome.ts";
import { testEnv } from "./support/client.ts";
import { makeRig } from "./support/rig.ts";

const cap = {
  kind: "unavailable",
  message: "16 execs are running already",
  hint: "try again when one is done",
};
const plainCap = `error: ${cap.message}\nhint: ${cap.hint}\n`;
const full: Output = {
  exit_code: 1,
  stdout: "",
  stderr: `${JSON.stringify({ error: cap })}\n`,
  hcDiagnostic: "rpc",
};
const ok: Output = { exit_code: 0, stdout: "started", stderr: "" };
const command: RemoteCommand = { device: "box", script: "cat", stdin: "request", timeout_s: 1 };
const capRefusal = {
  body: {
    code: "device_unavailable",
    details: { reason: "exec_cap", link: { phase: "not_reached", route: "exec" } },
  },
};

const fakeTime = (late = 0) => {
  let now = 0;
  const elapse = (ms: number): void => {
    now += ms;
  };
  const delays: number[] = [];
  const clock: Clock = {
    now: () => now,
    after: async (ms) => {
      delays.push(ms);
      elapse(ms + late);
    },
  };
  return { clock, delays, elapse, random: () => 0.5 };
};

test("exec cap retries the same request with jitter and subtracts elapsed time", async () => {
  const time = fakeTime();
  const attempts: RemoteCommand[] = [];
  const output = await retryHcExec(
    command,
    async (attempt) => {
      attempts.push(attempt);
      time.elapse(10);
      return attempts.length < 3 ? full : ok;
    },
    time,
  );
  expect(output).toEqual(ok);
  expect(time.delays).toEqual([37.5, 75]);
  expect(attempts).toEqual([
    command,
    { ...command, timeout_s: 0.9525 },
    { ...command, timeout_s: 0.8675 },
  ]);
});

test("exec cap exhaustion by retry count is a typed not-reached refusal", async () => {
  const time = fakeTime();
  let attempts = 0;
  const failure: unknown = await retryHcExec(
    command,
    async () => {
      attempts += 1;
      return full;
    },
    time,
  ).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Refusal);
  expect(failure).toMatchObject(capRefusal);
  expect(attempts).toBe(4);
  expect(time.delays).toEqual([37.5, 75, 150]);
});

test.each([
  { timeout_s: 0.02, late: 0, delays: [] },
  { timeout_s: 0.05, late: 20, delays: [37.5] },
])("exec cap never resends after its deadline ($timeout_s s, $late ms timer lag)", async (row) => {
  const time = fakeTime(row.late);
  let attempts = 0;
  const failure: unknown = await retryHcExec(
    { ...command, timeout_s: row.timeout_s },
    async () => {
      attempts += 1;
      return full;
    },
    time,
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject(capRefusal);
  expect(attempts).toBe(1);
  expect(time.delays).toEqual([...row.delays]);
});

test("cancellation wakes an armed exec cap delay without resending", async () => {
  const stop = new AbortController();
  const armed = Promise.withResolvers<AbortSignal | undefined>();
  const clock: Clock = {
    now: () => 0,
    after: (_ms, signal) =>
      new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => resolve(), { once: true });
        armed.resolve(signal);
        // Give a mutant that forgets the signal a way to settle after the assertion.
        if (signal === undefined) resolve();
      }),
  };
  let attempts = 0;
  const finished = retryHcExec(
    { ...command, signal: stop.signal },
    async () => {
      attempts += 1;
      return full;
    },
    { clock, random: () => 0 },
  ).catch((error: unknown) => error);
  const signal = await armed.promise;
  stop.abort();
  expect(await finished).toMatchObject({
    body: { details: { reason: "aborted", link: { phase: "not_reached" } } },
  });
  expect(signal).toBe(stop.signal);
  expect(attempts).toBe(1);
});

const ambiguous: readonly [string, Output][] = [
  ["command output with an exact cap lookalike", { ...full, hcDiagnostic: "cli", exit_code: 1 }],
  ["whitespace on stdout", { ...full, stdout: " " }],
  ["JSON preceded by a command log", { ...full, stderr: `log\n${full.stderr}` }],
  ["wrong JSON error kind", { ...full, stderr: full.stderr.replace("unavailable", "internal") }],
  ["wrong JSON hint", { ...full, stderr: full.stderr.replace(cap.hint, "try later") }],
  [
    "plain text with extra stderr",
    { ...full, hcDiagnostic: "cli", exit_code: 5, stderr: `${plainCap}lost connection\n` },
  ],
  [
    "generic unavailable error",
    { ...full, stderr: full.stderr.replace(cap.message, "the core stopped during the exec") },
  ],
];

test.each(ambiguous)("exec never resends ambiguous delivery: %s", async (_name, output) => {
  const time = fakeTime();
  const result = await retryHcExec(command, async () => output, time);
  expect(result).toEqual(output);
  expect(time.delays).toEqual([]);
  expect(reachLost("hc", "box", result).body.details?.["link"]).toEqual({
    phase: "unanswered",
    route: "exec",
  });
});

test("exec link retries both the socket hello and the actual harnesses call after cap refusals", async () => {
  const rig = makeRig();
  const sock = join(rig.base, "hc.sock");
  const calls: string[] = [];
  const server = createServer((conn) => {
    let request = "";
    conn.on("data", (chunk: Buffer) => {
      request += chunk.toString();
      if (!request.endsWith("\n")) return;
      const rpc: { id: number; method: string; params: { argv: string[] } } = JSON.parse(request);
      const op = rpc.params.argv.at(-1) ?? "";
      const seen = calls.includes(`${rpc.method}:${op}`);
      calls.push(`${rpc.method}:${op}`);
      const answer =
        op === "hello"
          ? { kind: "ok", link: 1, access: "read", preset_ceiling: "default", ops: ["harnesses"] }
          : { kind: "ok", harnesses: [{ id: "example" }] };
      const body = seen
        ? { result: { code: 0, stdout: Buffer.from(JSON.stringify(answer)).toString("base64") } }
        : {
            error: { code: -32000, message: cap.message, data: { kind: cap.kind, hint: cap.hint } },
          };
      conn.end(`${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...body })}\n`);
    });
  });
  const after = spyOn(systemClock, "after").mockImplementation(async () => {});
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sock, resolve);
    });
    const client = connect({
      home: rig.base,
      env: { ...testEnv(rig), FAP_DRIVERS_TRANSPORT: "hc", HC_SOCKET: sock },
    });
    const link = execLink(client.settings, command.device);
    try {
      expect(await link.call("harnesses", {})).toMatchObject({
        kind: "ok",
        harnesses: [{ id: "example" }],
      });
      expect(calls).toEqual([
        "machine.exec:hello",
        "machine.exec:hello",
        "machine.exec:harnesses",
        "machine.exec:harnesses",
      ]);
    } finally {
      await link.close();
    }
  } finally {
    after.mockRestore();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    rig.dispose();
  }
});

test.each([
  ["JSON", full.stderr],
  ["plain", plainCap],
])(
  "raw remote script receives typed exhaustion from a CLI %s diagnostic",
  async (_format, stderr) => {
    const rig = makeRig();
    try {
      const env = testEnv(rig);
      writeFileSync(
        join(rig.base, "stand-ins", "hc"),
        `#!/bin/sh\nprintf '%s' '${stderr}' >&2\nexit 5\n`,
      );
      const settings = connect({
        home: rig.base,
        env: { ...env, HC_SOCKET: join(rig.base, "absent"), FAP_DRIVERS_TRANSPORT: "hc" },
      }).settings;
      const failure: unknown = await runScript(settings, { ...command, timeout_s: 0.001 }).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Refusal);
      expect(failure).toMatchObject(capRefusal);
    } finally {
      rig.dispose();
    }
  },
);

test("CLI never resends a command that itself printed the exact cap diagnostic and exited 5", async () => {
  const rig = makeRig();
  try {
    const env = testEnv(rig);
    const delivered = join(rig.base, "delivered");
    const result = JSON.stringify({
      code: 5,
      signal: null,
      timed_out: false,
      truncated: false,
      ms: 1,
      stdout: "",
      stderr: Buffer.from(full.stderr).toString("base64"),
    });
    writeFileSync(
      join(rig.base, "stand-ins", "hc"),
      `#!/bin/sh
if [ -e '${delivered}' ]; then exit 99; fi
: > '${delivered}'
for arg; do
  if [ "$arg" = "--json" ]; then printf '%s\\n' '${result}'; exit 0; fi
  if [ "$arg" = "--" ]; then break; fi
done
printf '%s' '${full.stderr}' >&2
exit 5
`,
    );
    const settings = connect({
      home: rig.base,
      env: { ...env, HC_SOCKET: join(rig.base, "absent"), FAP_DRIVERS_TRANSPORT: "hc" },
    }).settings;
    const output = await runScript(settings, command);
    expect(output).toEqual({ exit_code: 5, stdout: "", stderr: full.stderr });
    expect(reachLost("hc", command.device, output).body.details?.["link"]).toEqual({
      phase: "unanswered",
      route: "exec",
    });
  } finally {
    rig.dispose();
  }
});
