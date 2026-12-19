import { existsSync } from "node:fs";
import { join } from "node:path";
import { isRecord, waitForFile } from "../core/disk/files.ts";
import { isSameProcess, readLock } from "../core/process/lock.ts";
import { decide } from "../driver-kit/approvals.ts";
import {
  acpBench,
  errorCodeOf,
  onV2,
  replyOf,
  RESUMABLE_V1 as RESUMABLE,
  resultOf,
} from "./acp-kit.ts";
import { call, inFolders, offered, turnIn, V2_NONE } from "./acp-host-kit.ts";
import type { Bench } from "./bench.ts";
import { WAIT_MS } from "./bench.ts";
import {
  ClauseFailed,
  judge,
  notClaimed,
  probe,
  startThread,
  type Check,
  type Kit,
} from "./clause.ts";

// A09-TERMINAL (plan section 7.2): the agent's commands run without a shell inside the thread's
// folders, only under a preset that declared terminals; their output is kept to the byte limit,
// cut at a character boundary; and none outlives the runner.

export const terminals: Check = async (kit) => {
  if (onV2(kit)) return notClaimed(V2_NONE);
  const presets = offered(kit);
  if (!presets.includes("full-access"))
    return notClaimed("no preset the surface offers allows a command");
  return inFolders(async ({ work, outside }) => {
    const bench = acpBench(kit, "terminal", {
      caps: RESUMABLE,
      script: [
        call("t0", "terminal/create", {
          command: "sh",
          args: ["-c", "printf hi; exit 4"],
          outputByteLimit: 1,
        }),
        call("t1", "terminal/wait_for_exit", { terminalId: "$terminalId" }),
        call("t2", "terminal/output", { terminalId: "$terminalId" }),
        call("t3", "terminal/release", { terminalId: "$terminalId" }),
        // "é" then "a" is c3 a9 61: a 2-byte tail would split the "é", so only "a" is kept.
        call("u0", "terminal/create", {
          command: "printf",
          args: ["\\303\\251a"],
          outputByteLimit: 2,
        }),
        call("u1", "terminal/wait_for_exit", { terminalId: "$terminalId" }),
        call("u2", "terminal/output", { terminalId: "$terminalId" }),
        call("u3", "terminal/release", { terminalId: "$terminalId" }),
        call("t4", "terminal/create", { command: `touch ${join(work, "planted")}` }),
        call("t5", "terminal/create", { command: "pwd", cwd: outside }),
        call("k0", "terminal/create", { command: "sleep", args: ["30"] }),
        call("k1", "terminal/kill", { terminalId: "$terminalId" }),
        call("k2", "terminal/wait_for_exit", { terminalId: "$terminalId" }),
        call("k3", "terminal/create", { command: "sleep", args: ["30"] }),
      ],
    });
    await turnIn(kit, bench, work, "full-access");
    const facts = bench.facts();
    const narrow = presets.find((preset) => decide(preset, "command") === "decline");
    const denied =
      narrow === undefined
        ? undefined
        : acpBench(kit, `terminal-${narrow}`, {
            caps: RESUMABLE,
            script: [call("d0", "terminal/create", { command: "true" })],
          });
    if (denied !== undefined && narrow !== undefined) await turnIn(kit, denied, work, narrow);
    const orphaned = await runnerDies(kit, work);
    return judge(
      [
        [orphaned.length === 0, `a terminal outlived its runner: pids ${orphaned.join(" ")}`],
        [resultOf(replyOf(facts, "t1"))["exitCode"] === 4, "the exit code of a command"],
        [
          JSON.stringify(resultOf(replyOf(facts, "t2"))) ===
            JSON.stringify({
              output: "i",
              truncated: true,
              exitStatus: { exitCode: 4, signal: null },
            }),
          `output past the byte limit: ${JSON.stringify(resultOf(replyOf(facts, "t2")))}`,
        ],
        [
          resultOf(replyOf(facts, "u2"))["output"] === "a" &&
            resultOf(replyOf(facts, "u2"))["truncated"] === true,
          `output cut at a character boundary: ${JSON.stringify(resultOf(replyOf(facts, "u2")))}`,
        ],
        [
          errorCodeOf(replyOf(facts, "t4")) === -32602 && !existsSync(join(work, "planted")),
          "a command no shell reads",
        ],
        [errorCodeOf(replyOf(facts, "t5")) === -32602, "a cwd outside the thread's folders"],
        [typeof resultOf(replyOf(facts, "k2"))["signal"] === "string", "a killed command's exit"],
        [
          denied === undefined || errorCodeOf(replyOf(denied.facts(), "d0")) === -32601,
          `a terminal under ${narrow ?? "no narrower preset"}, which declared none`,
        ],
      ],
      "commands run without a shell inside the thread's folders, only where the preset declared terminals",
    );
  });
};

// The live processes whose program, by name, and arguments start with `marker` (ps, Linux and macOS).
const running = async (marker: string): Promise<number[]> => {
  const ps = Bun.spawn(["ps", "-A", "-o", "pid=,stat=,args="], { stdout: "pipe" });
  return (await new Response(ps.stdout).text()).split("\n").flatMap((line) => {
    const [pid, stat = "", program = "", ...args] = line.trim().split(/\s+/);
    const named = [program.split("/").at(-1), ...args].join(" ");
    return named.startsWith(marker) && !stat.startsWith("Z") ? [Number(pid)] : [];
  });
};

// A held turn whose agent started a terminal with a background child; its runner is killed by the
// pid in the thread's lock, as C13 does. Answers what of the terminal still runs once the bound
// passes. A death has no event to wait on, so its absence is looked for until then.
// The terminal's command says `ready` once both of its children run: its first chunk is read
// from the thread's stream as it is told.
const saidReady = async (bench: Bench, thread: string): Promise<boolean> => {
  for await (const event of bench.client.events({ thread, replay: true, vocabulary: 2 })) {
    if (!isRecord(event) || event["kind"] !== "terminal_chunk") continue;
    const data = typeof event["data"] === "string" ? event["data"] : "";
    if (Buffer.from(data, "base64").toString().includes("ready")) return true;
  }
  return false;
};

const runnerDies = async (kit: Kit, work: string): Promise<number[]> => {
  const marker = `sleep 30.${Date.now() % 1000}`;
  const bench = acpBench(
    kit,
    "terminal-runner-dies",
    {
      caps: RESUMABLE,
      script: [
        call("o0", "terminal/create", {
          command: "sh",
          args: ["-c", `${marker}1 & ${marker}2 & echo ready; wait`],
        }),
      ],
    },
    ["hold"],
  );
  const thread = await startThread(kit, bench, {
    prompt: probe("orphan"),
    cwd: work,
    permission_preset: "full-access",
  });
  if (!(await waitForFile(bench.held, WAIT_MS))) throw new ClauseFailed("the turn never held");
  const lock = await readLock(bench.dir(thread));
  const runner = lock?.pid;
  if (runner === undefined || !(await isSameProcess(runner, lock?.started_at)))
    throw new ClauseFailed("no live runner of this kit holds the turn");
  if (!(await saidReady(bench, thread))) throw new ClauseFailed("the terminal never said ready");
  if ((await running(marker)).length !== 2)
    throw new ClauseFailed("the terminal's commands never ran");
  process.kill(runner, "SIGKILL");
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const left = await running(marker);
    if (left.length === 0 || Date.now() > deadline) return left;
    await Bun.sleep(50);
  }
};
