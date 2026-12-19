import { expect, test } from "bun:test";
import { join } from "node:path";
import { isRecord } from "../../../src/core/disk/files.ts";
import type { Result } from "../../../src/core/primitives/result.ts";
import { answerCall } from "../../../src/link/answer.ts";
import { callerFrame, encode, ERROR_REPLY, hostFrame } from "../../../src/link/frames.ts";
import { serveLink, type Answer } from "../../../src/link/serve.ts";
import { callerFrames, pipePair, type PipePair } from "../fault-pipe.ts";
import { answer, framesOn, handCaller } from "./by-hand.ts";
import { helloBody, type Kit } from "./kit.ts";

// L01 to L07, L37 and L38: the frames, how the host admits them, and the handshake.

const FIXTURE = join(import.meta.dir, "..", "..", "fixtures", "link", "frames.ndjson");
const KINDS = ["hello", "call", "subscribe", "close", "credit", "cancel"];
const REPLIES = ["result", "error", "event", "end"];

const detailsOf = (result: Result<object>): Readonly<Record<string, unknown>> =>
  result.kind === "error" ? { code: result.error.code, ...result.error.details } : { ...result };

const callsIn = (pairs: readonly PipePair[]) =>
  callerFrames(pairs.flatMap((pair) => pair.sent())).filter(
    (frame) => "id" in frame && frame.method === "call",
  );

// A host that answers hello with `body` and then only reads, as one too old or too new would.
const greeting = (body: object) => async (pair: PipePair) => {
  for await (const frame of framesOn(pair.far))
    if ("id" in frame && frame.method === "hello")
      await answer(pair.far, { id: frame.id, result: { ...body } });
};

export const protocolClauses = (kit: () => Kit) => {
  test("L01 [pipe] every frame kind round-trips to frames.ndjson", async () => {
    const lines = (await Bun.file(FIXTURE).text()).split("\n").filter((line) => line !== "");
    const kinds = lines.map((line) => {
      const frame = callerFrame(line) ?? hostFrame(line);
      if (frame === undefined || encode(frame) !== line) return `unread: ${line}`;
      return "method" in frame ? frame.method : "result" in frame ? "result" : "error";
    });

    expect(new Set(kinds)).toEqual(new Set([...KINDS, ...REPLIES]));
  });

  test("L02 [pipe] replies out of order and two subscriptions, split inside characters, reach their own consumer", async () => {
    const event = (seq: number, text: string) => ({
      kind: "assistant",
      seq,
      turn_id: "t0001",
      at: "2026-11-28T00:00:00.000Z",
      text,
    });
    const route = kit().piped({
      pair: () => ({ bytewise: true }),
      host: async (pair) => {
        const calls: number[] = [];
        const subs: number[] = [];
        for await (const frame of framesOn(pair.far)) {
          if (!("id" in frame)) continue;
          const { id } = frame;
          if (frame.method === "hello") await answer(pair.far, { id, result: helloBody() });
          if (frame.method === "call") calls.push(id);
          if (frame.method === "subscribe") {
            subs.push(id);
            await answer(pair.far, { id, result: { sub: id } });
          }
          if (frame.method === "call" && calls.length === 2)
            for (const at of [1, 0])
              await answer(pair.far, {
                id: calls[at] ?? 0,
                result: { kind: "ok", said: ["ä", "🌍"][at] },
              });
          if (frame.method !== "subscribe" || subs.length < 2) continue;
          for (const [at, sub] of subs.entries())
            await answer(pair.far, {
              method: "event",
              params: { sub, event: { kind: "cursor", seq: at } },
            });
          for (const seq of [1, 2])
            for (const [at, sub] of subs.entries())
              await answer(pair.far, {
                method: "event",
                params: { sub, event: event(seq, `${["naïve", "日本"][at]} ${seq}`) },
              });
          for (const sub of subs) await answer(pair.far, { method: "end", params: { sub } });
        }
      },
    });
    const [first, second] = await Promise.all([
      route.link.call("thread_list", {}),
      route.link.call("thread_list", {}),
    ]);
    const streams = await Promise.all(
      ["x", "y"].map(async (thread) =>
        (await Array.fromAsync(route.link.subscribe({ thread }))).map((value) =>
          "text" in value ? value.text : value.kind,
        ),
      ),
    );

    expect({ first, second, streams }).toEqual({
      first: { kind: "ok", said: "ä", device: "piped" },
      second: { kind: "ok", said: "🌍", device: "piped" },
      streams: [
        ["cursor", "naïve 1", "naïve 2"],
        ["cursor", "日本 1", "日本 2"],
      ],
    });
  });

  test("L03 [pipe] a call before hello, a reused id, a line that is not JSON: nothing dispatched, the pipe closed", async () => {
    const hello = encode({ id: 1, method: "hello", params: { versions: [1] } });
    const call = (id: number) =>
      encode({ id, method: "call", params: { op: "thread_list", params: {} } });
    const run = async (lines: readonly string[]) => {
      const pair = pipePair();
      let dispatched = 0;
      const counting: Answer = (op, ...rest) => {
        if (op !== "hello") dispatched += 1;
        return answerCall(op, ...rest);
      };
      const serving = serveLink(pair.far, kit().clock.clock, counting);
      for (const line of lines) await pair.near.write(line).catch(() => undefined);
      await serving;
      const closed = await pair.near.write(hello).then(
        () => false,
        () => true,
      );
      return { dispatched, closed };
    };

    const seen = [
      await run([call(1)]),
      await run([hello, call(1)]),
      await run([hello, "not json {", call(2)]),
    ];

    expect(seen).toEqual(Array.from({ length: 3 }, () => ({ dispatched: 0, closed: true })));
  });

  test("L37 [pipe] a hello offering no version the host speaks is refused with the host's versions, and nothing after it is dispatched", async () => {
    const pair = pipePair();
    let dispatched = 0;
    const counting: Answer = (op, ...rest) => {
      dispatched += 1;
      return answerCall(op, ...rest);
    };
    const serving = serveLink(pair.far, kit().clock.clock, counting);
    const caller = handCaller(pair.near);

    const replied = await caller.request({ method: "hello", params: { versions: [2, 7] } });
    await pair.near
      .write(encode({ id: 2, method: "call", params: { op: "thread_list", params: {} } }))
      .catch(() => undefined);
    await serving;
    const refusing = kit().piped({
      host: async (far) => {
        for await (const frame of framesOn(far.far))
          if ("id" in frame && frame.method === "hello")
            await answer(far.far, {
              id: frame.id,
              error: { code: ERROR_REPLY.link_version, message: "no", data: { versions: [2] } },
            });
      },
    });
    const answered = await refusing.link.call("thread_list", {});

    expect({ replied, dispatched }).toEqual({
      replied: {
        id: 1,
        error: {
          code: ERROR_REPLY.link_version,
          message: expect.any(String),
          data: { versions: [1] },
        },
      },
      dispatched: 0,
    });
    expect({ answered: detailsOf(answered), calls: callsIn(refusing.opened).length }).toMatchObject(
      {
        answered: { code: "unsupported", reason: "link_version", link: "2" },
        calls: 0,
      },
    );
  });

  test("L38 [pipe] a thread call without selector is invalid_arguments naming the field, not a version gap", async () => {
    const pair = pipePair();
    const serving = serveLink(pair.far, kit().clock.clock);
    const caller = handCaller(pair.near);

    await caller.request({ method: "hello", params: { versions: [1] } });
    const replied = await caller.request({
      method: "call",
      params: { op: "thread_read", params: { thread: "nothing" } },
    });
    await caller.request({ method: "close", params: {} });
    await serving;

    expect(replied).toMatchObject({
      result: {
        kind: "error",
        error: {
          code: "invalid_arguments",
          details: { reason: "missing_field", field: "selector" },
        },
      },
    });
  });

  test("L04 [pipe] two concurrent first calls send exactly one hello", async () => {
    const route = kit().piped();

    await Promise.all([route.link.call("thread_list", {}), route.link.call("thread_list", {})]);

    const hellos = callerFrames(route.opened.flatMap((pair) => pair.sent())).filter(
      (frame) => "id" in frame && frame.method === "hello",
    );
    expect(hellos.length).toBe(1);
  });

  test("L05 [pipe] a host that offers only link 2 is unsupported, and no call is sent", async () => {
    const route = kit().piped({ host: greeting({ ...helloBody(), link: 2 }) });

    const answered = await route.link.call("thread_list", {});

    expect({ answered: detailsOf(answered), calls: callsIn(route.opened).length }).toMatchObject({
      answered: { code: "unsupported", reason: "link_version" },
      calls: 0,
    });
  });

  test("L06 [pipe] an op absent from hello.ops is unsupported with the host's revision, and no call is sent", async () => {
    const ops = helloBody().ops.filter((op) => op !== "thread_list");
    const route = kit().piped({ host: greeting(helloBody(ops)) });

    const answered = await route.link.call("thread_list", {});

    expect({ answered: detailsOf(answered), calls: callsIn(route.opened).length }).toMatchObject({
      answered: { code: "unsupported", op: "thread_list", host_revision: "abc1234" },
      calls: 0,
    });
  });

  test("L07 [pipe] a usage exit 2 with empty stdout is old_skill, on any line of stderr; another early exit or the hello deadline is not_reached, with no fallback", async () => {
    const usage = { code: 2, stdout_bytes: 0, stderr: "usage:\n  cli.ts call <op>\n" };
    // ssh writes its own warnings on the same stderr, ahead of the far end's words.
    const warned = {
      ...usage,
      stderr: `Warning: Permanently added 'piped' to the list of known hosts.\n${usage.stderr}`,
    };
    const crash = { code: 1, stdout_bytes: 0, stderr: "error: cannot find module\n" };
    const ending = async (pair: PipePair) => {
      for await (const frame of framesOn(pair.far)) if ("id" in frame) pair.cut();
    };
    const verdict = async (route: ReturnType<Kit["piped"]>, late = false) => {
      const answered = route.link.call("thread_list", {});
      if (late) await kit().clock.advance(30_000);
      const details = detailsOf(await answered);
      const link = isRecord(details["link"]) ? details["link"] : {};
      return { reason: details["reason"], phase: link["phase"], opened: route.opened.length };
    };

    const seen = [
      await verdict(kit().piped({ pair: () => ({ exit: usage }), host: ending })),
      await verdict(kit().piped({ pair: () => ({ exit: warned }), host: ending })),
      await verdict(kit().piped({ pair: () => ({ exit: crash }), host: ending })),
      await verdict(kit().piped({ host: async () => undefined }), true),
    ];

    expect({ seen, reached: kit().reach.starts().length }).toEqual({
      seen: [
        { reason: "old_skill", phase: "not_reached", opened: 1 },
        { reason: "old_skill", phase: "not_reached", opened: 1 },
        { reason: "hello_failed", phase: "not_reached", opened: 1 },
        { reason: "hello_failed", phase: "not_reached", opened: 1 },
      ],
      reached: 0,
    });
  });
};
