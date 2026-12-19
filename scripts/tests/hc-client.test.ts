import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import {
  hcMachineExec,
  hcMachineList,
  hcTerminalGet,
  hcTerminalInterrupt,
  hcTerminalKill,
  hcTerminalRead,
  hcTerminalRm,
  hcTerminalRun,
  hcTerminalSend,
  hcTerminalWait,
} from "../src/core/fleet/hc-client.ts";
import { HcRpcError } from "../src/core/fleet/hc-rpc.ts";
import { existingHcSocket, hcSocketCandidates, hcSocketPath } from "../src/core/fleet/hc-socket.ts";
import { isRecord, type Json } from "../src/core/disk/files.ts";
import { runOn, transportOf } from "../src/device/reach.ts";
import { devicesFrom, reachRoster } from "../src/device/roster.ts";
import { fapDriver } from "../src/driver-kit/fap.ts";
import { kit } from "../src/driver-kit/kit.ts";
import type { FapSpec } from "../src/driver-kit/fap-spec.ts";
import { ok, quiet, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
const servers: Server[] = [];

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  rig.release();
  rig.dispose();
});

const disconnect = Symbol("close without replying");

type RpcHandler = (method: string, params: Record<string, unknown>) => unknown;

const listenRpc = async (socketPath: string, handler: RpcHandler): Promise<Server> => {
  const server = createServer((conn: Socket) => {
    let buffer = "";
    conn.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.trim() !== "") {
          const parsed: unknown = JSON.parse(line);
          if (isRecord(parsed)) {
            const id = parsed["id"];
            const method = typeof parsed["method"] === "string" ? parsed["method"] : "";
            const params = isRecord(parsed["params"]) ? parsed["params"] : {};
            (async () => handler(method, params))()
              .then((result) => {
                if (result === disconnect) {
                  conn.end();
                  return;
                }
                conn.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
              })
              .catch((error: unknown) => {
                const payload =
                  error instanceof HcRpcError
                    ? { code: error.code, message: error.message, data: error.data }
                    : {
                        code: -32000,
                        message: error instanceof Error ? error.message : String(error),
                      };
                conn.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: payload })}\n`);
              });
          }
        }
        nl = buffer.indexOf("\n");
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  servers.push(server);
  return server;
};

const barePath = (): string => {
  const emptyBin = join(rig.base, "empty-bin");
  mkdirSync(emptyBin, { recursive: true });
  return emptyBin;
};

test("socket discovery honors priority and isolates temp test homes", () => {
  const home = join(rig.base, "isolated-home");
  const configDir = join(rig.base, "cfg");
  const hcCfgDir = join(configDir, "herdr-core");
  mkdirSync(hcCfgDir, { recursive: true });
  writeFileSync(join(hcCfgDir, "config.toml"), 'socket = "~/from-config.sock"\n');

  expect(
    hcSocketPath({ HOME: home, XDG_CONFIG_HOME: configDir, HC_SOCKET: "~/explicit.sock" }, home),
  ).toBe(join(home, "explicit.sock"));

  expect(hcSocketPath({ HOME: home, XDG_CONFIG_HOME: configDir }, home)).toBe(
    join(home, "from-config.sock"),
  );

  // HC_SESSION bypasses config.toml socket override, and an outside XDG_RUNTIME_DIR is excluded.
  const isolated = hcSocketCandidates(
    {
      HOME: home,
      XDG_CONFIG_HOME: configDir,
      HC_SESSION: "qa",
      XDG_RUNTIME_DIR: "/run/user/999999",
    },
    home,
  );
  expect(isolated).toEqual([join(home, ".local", "state", "herdr-core", "qa", "qa.sock")]);
  expect(isolated.some((path) => path.startsWith("/run/user/"))).toBe(false);

  // An XDG_RUNTIME_DIR under the test home IS accepted.
  const underHomeRuntime = join(home, "runtime");
  expect(
    hcSocketCandidates({ HOME: home, HC_SESSION: "qa", XDG_RUNTIME_DIR: underHomeRuntime }, home),
  ).toEqual([
    join(underHomeRuntime, "herdr-core", "qa.sock"),
    join(home, ".local", "state", "herdr-core", "qa", "qa.sock"),
  ]);

  // Real home uses its uid/XDG runtime directory cleanly when no explicit socket is set.
  const real = homedir();
  const realCandidates = hcSocketCandidates({ HOME: real, XDG_RUNTIME_DIR: "/tmp/rt-test" }, real);
  expect(realCandidates[0]).toBe("/tmp/rt-test/herdr-core/default.sock");
});

for (const [name, reply] of [
  ["missing list", {}],
  ["wrong list type", { machines: "unpublished payload" }],
  ["null result", null],
  ["early EOF", disconnect],
] as const) {
  test(`socket roster distinguishes ${name} from an empty list and recovers`, async () => {
    const sock = join(rig.base, "roster.sock");
    const row = { name: "worker", state: "connected" };
    const replies: unknown[] = [reply, { machines: [] }, { machines: [null, row] }];
    await listenRpc(sock, () => replies.shift());
    const env = { ...testEnv(rig), PATH: barePath(), HC_SOCKET: sock };
    const { settings } = connect({ env, home: rig.base });
    const scan = async () => devicesFrom("hc", await reachRoster(settings), { rows: [] });
    const failed = await scan();
    expect(failed.reach_error).toContain("machine.list");
    expect(failed.reach_error).not.toContain("unpublished payload");
    const empty = await scan();
    expect(empty).not.toHaveProperty("reach_error");
    expect(empty.devices).toHaveLength(1);
    const recovered = await scan();
    expect(recovered).not.toHaveProperty("reach_error");
    expect(recovered.devices.map((device) => device.name)).toEqual(["local", "worker"]);
    expect(replies).toHaveLength(0);
  });
}

test("hcMachineList and hcMachineExec talk directly over Unix socket without hc on PATH", async () => {
  const sock = join(rig.base, "hc.sock");
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  await listenRpc(sock, (method, params) => {
    calls.push({ method, params });
    if (method === "machine.list") {
      return { machines: [{ name: "box-1", host: "box-1.local", state: "connected" }] };
    }
    if (method === "machine.exec") {
      if (params["on"] === "missing") {
        throw new HcRpcError('unknown machine "missing"', -32000, { kind: "machine_unknown" });
      }
      if (params["on"] === "timeout-box") {
        return { code: null, signal: null, timed_out: true, stdout: "", stderr: "" };
      }
      const stdin =
        typeof params["input"] === "string"
          ? Buffer.from(params["input"], "base64").toString("utf8")
          : "";
      return {
        code: 0,
        signal: null,
        timed_out: false,
        stdout: Buffer.from(`echo:${stdin}`, "utf8").toString("base64"),
        stderr: Buffer.from("warn\n", "utf8").toString("base64"),
      };
    }
    return {};
  });

  const env = { ...testEnv(rig), PATH: barePath(), HC_SOCKET: sock };
  const client = connect({ env, home: rig.base });
  expect(existingHcSocket(env, rig.base)).toBe(sock);
  expect(transportOf(client.settings)).toBe("hc");

  const roster = await reachRoster(client.settings);
  expect(roster).toEqual([{ name: "box-1", host: "box-1.local", state: "connected" }]);

  const out = await runOn(client.settings, {
    device: "box-1",
    script: "cat",
    stdin: "hello-한국어\n",
    timeout_s: 15,
  });
  expect(out).toEqual({
    exit_code: 0,
    stdout: "echo:hello-한국어\n",
    stderr: "warn\n",
  });

  const timed = await hcMachineExec(sock, { on: "timeout-box", argv: ["sleep", "5"], timeout: 1 });
  expect(timed.exit_code).toBe(124);

  const missing = await hcMachineExec(sock, { on: "missing", argv: ["true"], timeout: 5 });
  expect(missing.exit_code).toBe(4);
  expect(missing.stderr).toContain('"kind":"machine_unknown"');

  const aborted = new AbortController();
  aborted.abort();
  let abortErr: unknown;
  try {
    await hcMachineList(sock, aborted.signal);
  } catch (e) {
    abortErr = e;
  }
  expect(abortErr).toMatchObject({ name: "AbortError" });
  expect(calls.map((c) => c.method)).toEqual([
    "machine.list",
    "machine.exec",
    "machine.exec",
    "machine.exec",
  ]);
});

test("terminal.* helpers and terminal driver close_thread/locate work with socket only", async () => {
  const sock = join(rig.base, "term.sock");
  const methods: string[] = [];
  await listenRpc(sock, (method, params) => {
    methods.push(method);
    if (method === "terminal.get") {
      if (methods.filter((m) => m === "terminal.get").length === 1) {
        throw new HcRpcError('no terminal "t"', -32000, { kind: "not_found" });
      }
      return { name: params["terminal"], state: "live", status: { state: "idle" } };
    }
    if (method === "terminal.run") return { address: "t1", state: "live" };
    if (method === "terminal.wait")
      return {
        terminal: "t1",
        ended: true,
        reason: "status",
        status: "idle",
        turn: 1,
        children: [],
      };
    if (method === "terminal.read")
      return { text: "line-1\nanswer-42", complete: true, how: "history" };
    if (method === "terminal.send") {
      return {
        started: true,
        status: "working",
        turn: 1,
        wait: {
          terminal: "t1",
          ended: true,
          reason: "status",
          status: "idle",
          turn: 1,
          children: [],
        },
      };
    }
    if (method === "terminal.interrupt") return { interrupted: true };
    if (method === "terminal.kill") return { state: "finished" };
    if (method === "terminal.rm") return { removed: "t1" };
    return {};
  });

  let missingErr: unknown;
  try {
    await hcTerminalGet(sock, "missing");
  } catch (e) {
    missingErr = e;
  }
  expect(missingErr).toBeInstanceOf(HcRpcError);
  expect(await hcTerminalRun(sock, { name: "fap-t1", argv: ["cat"], wait: false })).toMatchObject({
    address: "t1",
  });
  expect(await hcTerminalGet(sock, "fap-t1")).toMatchObject({ status: { state: "idle" } });
  expect(await hcTerminalWait(sock, "fap-t1", 5)).toMatchObject({ ended: true });
  expect(await hcTerminalRead(sock, "fap-t1", 10)).toEqual({
    text: "line-1\nanswer-42",
    complete: true,
    how: "history",
  });
  expect(await hcTerminalSend(sock, "fap-t1", "hi", { wait: true, timeout: 10 })).toMatchObject({
    turn: 1,
  });
  expect(await hcTerminalInterrupt(sock, "fap-t1")).toMatchObject({ interrupted: true });
  expect(await hcTerminalKill(sock, "fap-t1")).toMatchObject({ state: "finished" });
  expect(await hcTerminalRm(sock, "fap-t1")).toMatchObject({ removed: "t1" });

  const binDir = join(rig.base, "agent-only-bin");
  mkdirSync(binDir, { recursive: true });
  const fakeAgent = join(binDir, "my-term-agent");
  writeFileSync(fakeAgent, "#!/bin/sh\necho 'my-term-agent 1.0'\n");
  chmodSync(fakeAgent, 0o755);
  const pathWithAgent = `${binDir}:${join(process.execPath, "..")}`;
  const spec: FapSpec = {
    fap: 1,
    id: "my-term-agent",
    label: "Terminal Agent",
    wire: "terminal",
    command: ["my-term-agent"],
  };
  const client = connect({
    env: { ...testEnv(rig), PATH: pathWithAgent, HC_SOCKET: sock },
    home: rig.base,
  });
  const listed = ok(await client.harnesses());
  expect(listed).toBeDefined();
  const driver = fapDriver(spec, kit);
  const host = {
    env: { ...testEnv(rig), PATH: pathWithAgent, HC_SOCKET: sock },
    home: rig.base,
    which: (name: string) => Bun.which(name, { PATH: pathWithAgent }) ?? undefined,
  };
  expect(driver.locate(host)).toBe(fakeAgent);
  const prior = methods.length;
  await driver.close_thread?.(
    {
      thread: "t1",
      binary: fakeAgent,
      cwd: rig.base,
      model: "default",
      preset: "auto",
      add_dirs: [],
      extra_args: [],
      env: {},
      hide: [],
    },
    host,
  );
  // A name without the original receipt cannot authorize a close.
  expect(methods).toHaveLength(prior);
});

test("hc-terminal bridge completes a hello+prompt turn via HC_SOCKET without hc binary", async () => {
  const sock = join(rig.base, "bridge.sock");
  let readCalls = 0;
  let running = false;
  let labels: unknown;
  await listenRpc(sock, (method, params) => {
    switch (method) {
      case "terminal.get":
        if (!running) throw new HcRpcError("not found", -32000, { kind: "not_found" });
        return { address: "t1", labels, state: "live", status: { state: "idle" } };
      case "terminal.run":
        labels = params["labels"];
        running = true;
        return { address: "t1", state: "live" };
      case "terminal.wait":
        return {
          terminal: "t1",
          ended: true,
          reason: "status",
          status: "idle",
          turn: 1,
          children: [],
        };
      case "terminal.read":
        readCalls += 1;
        return {
          text: readCalls === 1 ? "prompt>" : "prompt>\nhi\nBRIDGE-SOCKET-OK",
          complete: true,
          how: "history",
        };
      case "terminal.send":
        return {
          started: true,
          status: "working",
          turn: 1,
          wait: {
            terminal: "t1",
            ended: true,
            reason: "status",
            status: "idle",
            turn: 1,
            children: [],
          },
        };
      default:
        return {};
    }
  });

  const bridgePath = join(import.meta.dir, "..", "src", "bridges", "hc-terminal.ts");
  const child = Bun.spawn([process.execPath, bridgePath, "--", "my-agent"], {
    env: {
      ...process.env,
      PATH: barePath(),
      HOME: rig.base,
      HC_SOCKET: sock,
      FAP_THREAD: "bridge-sock-test",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const parsed: unknown[] = [];
  const nextFrame = async (): Promise<unknown> => {
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim() === "") continue;
        const value: unknown = JSON.parse(line);
        parsed.push(value);
        return value;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("bridge closed early");
      buf += decoder.decode(value, { stream: true });
    }
  };
  await child.stdin.write(`${JSON.stringify({ type: "hello", id: "h1" })}\n`);
  await nextFrame();
  await child.stdin.write(`${JSON.stringify({ type: "prompt", id: "p1", message: "hi" })}\n`);
  await child.stdin.end();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
  }
  for (const line of buf.split("\n")) {
    if (line.trim() !== "") parsed.push(JSON.parse(line));
  }
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(parsed).toEqual([
    { type: "ready", id: "h1" },
    { type: "ack", id: "p1", status: "active" },
    { type: "session", id: expect.any(String) },
    { type: "assistant", text: "BRIDGE-SOCKET-OK" },
    { type: "turn_ended", status: "success", response: "BRIDGE-SOCKET-OK" },
  ]);
});

test.each([true, false])(
  "reads and lists follow the agent PTY and close checks ownership, instance change %s",
  async (changed) => {
    const sock = join(rig.base, "owner.sock");
    const env = { ...testEnv(rig), HC_SOCKET: sock };
    writeFileSync(
      join(rig.base, "drivers", "worker.json"),
      JSON.stringify({
        fap: 1,
        id: "worker",
        label: "Worker",
        wire: "terminal",
        command: ["claude"],
      }),
    );
    let labels: Json = {};
    let state = "live";
    const reads: string[] = [];
    const changes: string[] = [];
    await listenRpc(sock, (method, params) => {
      const target = String(params["terminal"]);
      switch (method) {
        case "terminal.run":
          if (isRecord(params["labels"])) labels = params["labels"];
          changes.push("run");
          return { address: "t8", state: "live" };
        case "terminal.get":
          reads.push(target);
          return { address: "t8", labels, state, status: { state: "idle" } };
        case "terminal.wait":
          return { ended: true, status: "idle" };
        case "terminal.read":
          return { text: "ready", complete: true };
        case "terminal.kill":
          state = "finished";
          changes.push("kill:" + target);
          return { state };
        case "terminal.rm":
          changes.push("rm:" + target);
          return { removed: target };
        case "terminal.send":
          changes.push("send:" + target);
          return { wait: { ended: true, status: "idle" } };
        default:
          changes.push(method + ":" + target);
          return {};
      }
    });
    const client = connect({ env, home: rig.base });
    const { thread } = ok(await client.thread_create({ harness: "worker", prompt: "one" })).thread;
    const read = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
    expect(read.turn?.status).toBe("success");
    await quiet(client, thread);
    expect(labels["fap.thread"]).toBe(thread);
    expect(labels["fap.instance"]).toBeString();
    const ref = {
      provider: "herdr-core",
      terminal_id: "t8",
      ownership: "owned",
      instance_id: String(labels["fap.instance"]),
    } as const;
    expect(read.thread.terminal_ref).toEqual(ref);
    expect(read.thread.session_id).not.toBe(ref.terminal_id);
    const listedRef = async () => {
      const row = ok(await client.thread_list()).threads[0];
      expect(row).toBeDefined();
      return row && "terminal_ref" in row ? row.terminal_ref : undefined;
    };
    expect(await listedRef()).toEqual(ref);
    ok(await client.thread_send({ thread, message: "two" }));
    expect(ok(await client.thread_read({ thread, wait_ms: WAIT_MS })).turn?.status).toBe("success");
    await quiet(client, thread);
    expect(new Set(reads)).toEqual(new Set(["t8"]));
    if (changed) {
      labels = { ...labels, "fap.instance": Bun.randomUUIDv7() };
      expect(ok(await client.thread_read({ thread })).thread.terminal_ref).toBeUndefined();
      expect(await listedRef()).toBeUndefined();
    }
    ok(await client.thread_close({ thread }));
    expect(changes).toEqual([
      "run",
      "send:t8",
      "send:t8",
      ...(changed ? [] : ["kill:t8", "rm:t8"]),
    ]);
    expect(ok(await client.thread_read({ thread })).thread.terminal_ref).toBeUndefined();
  },
);

for (const interactive of [false, true]) {
  for (const stage of ["read", "verify", "sent"] as const) {
    test(`terminal abort at ${stage} honors the dispatch boundary (interactive=${interactive})`, async () => {
      const sock = join(rig.base, "abort.sock");
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let labels: unknown;
      let reads = 0;
      let checks = 0;
      const actions: string[] = [];
      const hold = async () => {
        reached.resolve();
        await release.promise;
      };
      await listenRpc(sock, async (method, params) => {
        switch (method) {
          case "terminal.run":
            labels = params["labels"];
            return { address: "t1", state: "live" };
          case "terminal.get":
            if (stage === "verify" && reads === 1 && ++checks === (interactive ? 2 : 1))
              await hold();
            return { address: "t1", labels, state: "live", status: { state: "idle" } };
          case "terminal.read":
            reads += 1;
            if (stage === "read" && reads === 1) await hold();
            return { text: "prompt>", complete: true };
          case "terminal.send":
            actions.push(String(params["text"]));
            if (stage === "sent" && actions.length === 1) await hold();
            return { wait: { ended: true, status: "idle" } };
          case "terminal.interrupt":
            actions.push("interrupt");
            return { interrupted: true };
          default:
            return { ended: true, status: "idle" };
        }
      });
      const bridge = join(import.meta.dir, "../src/bridges/hc-terminal.ts");
      const child = Bun.spawn(
        [process.execPath, bridge, ...(interactive ? ["--interactive"] : []), "--", "agent"],
        {
          env: { HOME: rig.base, PATH: barePath(), HC_SOCKET: sock, FAP_THREAD: "demo" },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          timeout: 10000,
        },
      );
      const write = async (frame: Json) => {
        await child.stdin.write(JSON.stringify(frame) + "\n");
        await child.stdin.flush();
      };
      const endings: Json[] = [];
      try {
        await write({ type: "hello", id: "h" });
        let buffer = "";
        const decoder = new TextDecoder();
        for await (const chunk of child.stdout) {
          buffer += decoder.decode(chunk, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const event: unknown = JSON.parse(line);
            if (!isRecord(event)) throw new Error("bad frame");
            if (event["type"] === "ready") {
              await write({ type: "prompt", id: "p1", message: "first" });
              await reached.promise;
              await write({ type: "abort" });
              // A steer ack proves the bridge read the abort before the RPC completes.
              await write({ type: "steer", id: "barrier" });
            }
            if (event["id"] === "barrier") release.resolve();
            if (event["type"] === "turn_ended") {
              endings.push(event);
              if (endings.length === 1)
                await write({ type: "prompt", id: "p2", message: "second" });
              else await child.stdin.end();
            }
          }
        }
        expect(await child.exited).toBe(0);
        expect(actions).toEqual(stage === "sent" ? ["first", "interrupt", "second"] : ["second"]);
        expect(endings.map((e) => [e["status"], e["undispatched"]])).toEqual([
          ["interrupted", stage === "sent" ? undefined : true],
          ["success", undefined],
        ]);
      } finally {
        release.resolve();
        if (child.exitCode === null) child.kill();
        await child.exited;
      }
    }, 15000);
  }
}
