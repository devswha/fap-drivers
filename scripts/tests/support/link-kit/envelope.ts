import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord, type Json } from "../../../src/core/disk/files.ts";
import { callerFrame, encode, type HostFrame } from "../../../src/link/frames.ts";
import { linkTo } from "../../../src/link/link.ts";
import { serveLink } from "../../../src/link/serve.ts";
import { ENV_CARRIED, HANDED_OPS, op_list } from "../../../src/ops/index.ts";
import { ok, WAIT_MS } from "../client.ts";
import { pipePair, type PipePair } from "../fault-pipe.ts";
import { answer, framesOn, handCaller } from "./by-hand.ts";
import { helloBody, ROUTES, type Kit, type Route } from "./kit.ts";

// L19 to L21: what a call carries across, whose handed values it runs with, and which pipe may
// carry them at all.

const TOKEN = "LINK_KIT_TOKEN";
const VALUE = "handed-value-0001";
const OPS = op_list().map((op) => op.name);
const MATRIX = Object.fromEntries(
  OPS.map((op) => [op, [ENV_CARRIED.includes(op), HANDED_OPS.includes(op)]]),
);

const answeringAll = async (pair: PipePair) => {
  for await (const frame of framesOn(pair.far)) {
    if (!("id" in frame) || (frame.method !== "hello" && frame.method !== "call")) continue;
    await answer(pair.far, {
      id: frame.id,
      result: frame.method === "hello" ? helloBody() : { kind: "ok" },
    });
  }
};

const createdThread = (frame: HostFrame): string => {
  const result = "result" in frame ? frame.result : {};
  const thread = isRecord(result["thread"]) ? result["thread"]["thread"] : undefined;
  if (typeof thread !== "string") throw new Error(`no thread created: ${JSON.stringify(frame)}`);
  return thread;
};

const sha256 = (value: string): string =>
  new Bun.CryptoHasher("sha256").update(value).digest("hex");

export const envelopeClauses = (kit: () => Kit, routes: readonly Route[] = ROUTES) => {
  if (routes.includes("pipe"))
    test("L19 [pipe] a call frame carries env_given and env exactly where the registry says, and a handed value nowhere else", async () => {
      const { reach, piped } = kit();
      const route = piped({ client: reach.client({ [TOKEN]: VALUE }), host: answeringAll });
      for (const op of OPS) await route.link.call(op, {});
      const matrix: Record<string, boolean[]> = {};
      const leaks: string[] = [];
      for (const line of route.opened.flatMap((pair) => pair.sent())) {
        const frame = callerFrame(line);
        if (frame === undefined || !("id" in frame) || frame.method !== "call") {
          if (line.includes(VALUE)) leaks.push(line);
          continue;
        }
        const { env, ...carried } = frame.params;
        matrix[frame.params.op] = ["env_given" in frame.params, env !== undefined];
        if (encode({ ...frame, params: carried }).includes(VALUE)) leaks.push(line);
      }

      expect({ matrix, leaks }).toEqual({ matrix: MATRIX, leaks: [] });
    });

  if (routes.includes("exec"))
    test("L19 [exec] a call's stdin carries env_given and env exactly where the registry says, and no argv holds a handed value", async () => {
      const { rig, reach } = kit();
      const log = join(rig.base, "envelopes");
      mkdirSync(log);
      const record = `n=$(ls "${log}" | grep -c argv)\nprintf '%s' "$*" >"${log}/$n.argv"\ncat >"${log}/$n.stdin"\necho '{"kind":"ok"}'`;
      const PATH = reach.program("ssh", record);
      const link = linkTo(reach.client({ PATH, [TOKEN]: VALUE }).settings, "peer");
      for (const op of OPS) await link.call(op, {});
      await link.close();
      const matrix: Record<string, boolean[]> = {};
      const leaks: string[] = [];
      for (let at = 0; at < readdirSync(log).length / 2; at += 1) {
        const argv = readFileSync(join(log, `${at}.argv`), "utf8");
        const input: unknown = JSON.parse(readFileSync(join(log, `${at}.stdin`), "utf8") || "{}");
        const enveloped = argv.includes("--envelope") && isRecord(input);
        const params: Json =
          enveloped && isRecord(input["params"]) ? input["params"] : isRecord(input) ? input : {};
        const op = / sh '?([a-z_]+)'?$/.exec(argv)?.[1] ?? argv;
        matrix[op] = ["env_given" in params, enveloped && isRecord(input) && "env" in input];
        if (argv.includes(VALUE) || JSON.stringify(params).includes(VALUE)) leaks.push(argv);
      }

      expect({ matrix, leaks }).toEqual({ matrix: MATRIX, leaks: [] });
    });

  test("L20 [pipe] two interleaved calls with different handed maps each run with their own, and the server's process.env is unchanged", async () => {
    const { clock, there } = kit();
    const before = { ...process.env };
    const pair = pipePair();
    const serving = serveLink(pair.far, clock.clock);
    const caller = handCaller(pair.near);
    await caller.request({ method: "hello", params: { versions: [1] } });
    const values = ["first-value-0001", "second-value-0002"];
    const created = await Promise.all(
      values.map((value, at) =>
        caller.request({
          method: "call",
          params: {
            op: "thread_create",
            params: { harness: "echo", name: `own-${at}`, prompt: `env-hash ${TOKEN}` },
            env_given: true,
            env: { [TOKEN]: value },
            selector: "bare",
          },
        }),
      ),
    );
    const responses: unknown[] = [];
    for (const frame of created)
      responses.push(
        ok(await there.thread_read({ thread: createdThread(frame), wait_ms: WAIT_MS })).turn
          ?.response,
      );
    const after = { ...process.env };
    pair.cut();
    await serving;

    expect({ responses, env: after }).toEqual({
      responses: values.map((value) => `echo: ${sha256(value)}`),
      env: before,
    });
  });

  test("L21 [pipe] a pipe that is not private refuses a client made with connect({ env }) before a byte is written", async () => {
    const route = kit().piped({ privacy: false });

    const answered = await route.link.call("thread_list", {});

    expect({
      refused:
        answered.kind === "error" ? [answered.error.code, answered.error.details?.["reason"]] : [],
      opened: route.opened.length,
    }).toEqual({ refused: ["unsupported", "env_not_private"], opened: 0 });
  });
};
