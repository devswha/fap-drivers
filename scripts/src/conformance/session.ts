import { existsSync } from "node:fs";
import { join } from "node:path";
import { waitForFile } from "../core/disk/files.ts";
import { TurnId } from "../core/primitives/ids.ts";
import { readSession } from "../core/thread-store/store.ts";
import { turnFiles } from "../core/thread-store/turns.ts";
import { WAIT_MS } from "./waits.ts";
import {
  expectOk,
  judge,
  launches,
  loggedEvents,
  probe,
  required,
  startThread,
  stdinWith,
  type Check,
} from "./clause.ts";
import { FAIL_TEXT } from "./protocol.ts";

// C01-C04: one turn, the session it opens, the turn that resumes it, a turn that fails.

export const first: Check = async (kit) => {
  const bench = kit.bench("first");
  const prompt = probe("first");
  const thread = await startThread(kit, bench, { prompt });
  const result = required(await bench.result(thread, "t0001"), "the first turn");
  const quiet = await bench.idle(thread);
  const facts = bench.facts();
  const events = loggedEvents(bench.dir(thread)).filter((event) => event.turn_id === "t0001");
  const started = launches(facts);
  // A driver that declares its message on argv has told the caller so; the clause takes it at
  // its word instead of failing it for the harness's own interface.
  const onArgv = kit.driver.capabilities.message_on_argv === true;
  const answered = `answered ${JSON.stringify(result.response.slice(0, 40))}`;
  return judge(
    [
      [quiet, "the runner did not exit after the turn"],
      [result.status === "success", `the turn ended ${result.status}: ${result.error ?? ""}`],
      [result.response.trim() !== "", "the response is empty"],
      [started.length === 1, `${started.length} launches for one turn`],
      [stdinWith(facts, prompt).length > 0, "the prompt never reached the harness's input"],
      [
        onArgv || started.every((launch) => !launch.argv.some((arg) => arg.includes(prompt))),
        "the prompt is on the harness's argv",
      ],
      [
        events.at(0)?.kind === "turn_started" && events.at(-1)?.kind === "turn_ended",
        `the turn's events are ${events.map((event) => event.kind).join(", ")}`,
      ],
    ],
    onArgv ? `${answered}; the message travels on argv, as the driver declares` : answered,
  );
};

export const ref: Check = async (kit) => {
  const bench = kit.bench("ref", { modes: ["hold"] });
  const thread = await startThread(kit, bench, { prompt: probe("ref") });
  const held = await waitForFile(bench.held, WAIT_MS);
  const stored = held && (await waitForFile(join(bench.dir(thread), "session.json"), WAIT_MS));
  const running = !existsSync(turnFiles(bench.dir(thread), TurnId("t0001")).result);
  bench.release();
  const result = await bench.result(thread, "t0001");
  return judge(
    [
      [held, "the harness never held the turn"],
      [stored, "no session ref was stored while the turn ran"],
      [running, "the turn had already ended when the ref was stored"],
      [result?.status === "success", `the turn ended ${result?.status ?? "never"}`],
    ],
    "the ref was stored while the turn was still running",
  );
};

export const resume: Check = async (kit) => {
  const bench = kit.bench("resume");
  const thread = await startThread(kit, bench, { prompt: probe("resume one") });
  required(await bench.result(thread, "t0001"), "the first turn");
  const restarted = await bench.idle(thread);
  const session = required(await readSession(bench.dir(thread)), "a stored session ref");
  expectOk(
    await bench.client.thread_send({ thread, message: probe("resume two"), delivery: "follow_up" }),
    "send",
  );
  const second = required(await bench.result(thread, "t0002"), "the second turn");
  const started = launches(bench.facts());
  const carries = (arg: string): boolean =>
    arg.includes(session.id) || (session.file !== undefined && arg.includes(session.file));
  return judge(
    [
      [restarted, "the first runner did not exit, so no restart happened"],
      [second.status === "success", `the second turn ended ${second.status}`],
      [started.length === 2, `${started.length} launches for two runner lifetimes`],
      [
        [...(started.at(-1)?.argv ?? []), ...(started.at(-1)?.session_env ?? [])].some(carries),
        `the second launch does not carry the session ref ${session.id}`,
      ],
    ],
    `the second launch carries ${session.id}`,
  );
};

export const failure: Check = async (kit) => {
  const bench = kit.bench("error", { modes: ["fail"] });
  const thread = await startThread(kit, bench, { prompt: probe("error") });
  const result = required(await bench.result(thread, "t0001"), "the failing turn");
  return judge(
    [
      [result.status === "error", `the turn ended ${result.status}`],
      [
        result.error?.includes(FAIL_TEXT) === true,
        `the error does not carry the harness's text: ${result.error ?? "(none)"}`,
      ],
    ],
    "the harness's own failure text is the turn's error",
  );
};
