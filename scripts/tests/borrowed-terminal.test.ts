import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { borrowTerminal, type Selection, type TerminalOwner } from "../borrow.ts";
import { connect } from "../sdk.ts";
import { ok } from "./support/client.ts";
import { setCeilings } from "./support/ceilings.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

// A regular file passes discovery but will fail any attempt to drive hc.
// The owner below is the only party that can deliver a turn.
function fixture(harness: Selection["harness"] = "agy") {
  const base = mkdtempSync(join(tmpdir(), "fap-borrow-"));
  const socket = join(base, "hc.sock");
  writeFileSync(socket, "");
  const options = {
    home: base,
    workspace: base,
    state_dir: join(base, "state"),
    bins: { [harness]: "/bin/false" },
    env: { ...process.env, HC_SOCKET: socket },
  };
  const client = connect(options);
  const other = connect(options);
  const selected: Selection = {
    conversation: "already-open",
    core_id: "one",
    harness,
    terminal: {
      address: "t7",
      labels: { "herdr.tab": "review" },
      state: "live",
      pid: 700,
      created_ms: 100,
      argv: [harness],
      cwd: base,
      screen: "normal",
      rows: 20,
      cols: 80,
      status: { state: "idle" },
    },
  };
  let current: Selection | undefined = selected;
  const sent: string[] = [];
  const owner: TerminalOwner = {
    inspect: async () => current,
    dispatch: async ({ message }) => {
      sent.push(message);
      return "answer " + sent.length;
    },
  };
  const borrow = () =>
    borrowTerminal(client, { selected, owner, permission_preset: "full-access", requests: "wait" });
  cleanups.push(async () => {
    await Promise.all([client.close(), other.close()]);
    rmSync(base, { recursive: true, force: true });
  });
  return {
    base,
    client,
    other,
    selected,
    owner,
    sent,
    borrow,
    select: (s?: Selection) => {
      current = s;
    },
  };
}

for (const harness of ["agy", "claude", "codex"] as const) {
  test(
    harness + " borrows an existing conversation across turns and release only closes the thread",
    async () => {
      const { borrow, client, sent, selected } = fixture(harness);
      const { thread, release } = await borrow();
      const view = ok(await client.here.thread_read({ thread })).thread;
      expect(view).toMatchObject({
        harness,
        model: "native",
        surface: "terminal-borrowed",
        terminal_ref: { terminal_id: "t7", ownership: "borrowed" },
      });
      for (const n of [1, 2]) {
        const input = { thread, message: "review " + n, idempotency_key: "turn-" + n };
        const receipt = ok(await client.here.thread_send(input));
        if (!("turn_id" in receipt)) throw new Error("Expected a turn receipt");
        const read = ok(await client.here.thread_read({ thread, wait_ms: 5000 }));
        expect(read.turn).toMatchObject({
          status: "success",
          turn_id: receipt.turn_id,
          response: "answer " + n,
        });
        expect(read.thread.terminal_ref).toEqual(view.terminal_ref);
        expect(ok(await client.here.thread_send(input))).toMatchObject({
          turn_id: receipt.turn_id,
        });
      }
      expect(ok(await release()).closed).toBe(true);
      const final = ok(await client.here.thread_read({ thread }));
      expect(final.thread.terminal_ref).toBeUndefined();
      expect(final.turn?.response).toBe("answer 2");
      expect(sent).toEqual(["review 1", "review 2"]);
      expect(selected.terminal.labels).toEqual({ "herdr.tab": "review" });
      const again = await borrow();
      expect(
        ok(await client.here.thread_read({ thread: again.thread })).thread.terminal_ref
          ?.instance_id,
      ).not.toBe(view.terminal_ref?.instance_id);
      await again.release();
    },
  );
}

test("only the live owner may submit and one terminal cannot be borrowed twice", async () => {
  const { borrow, client, other, sent } = fixture();
  const grant = await borrow();
  const { thread } = grant;
  await expect(borrow()).rejects.toThrow("already writes");
  expect(ok(await other.here.thread_read({ thread })).thread.terminal_ref).toBeUndefined();
  expect((await other.here.thread_send({ thread, message: "no" })).kind).toBe("error");
  expect(
    (
      await client.here.thread_create({
        harness: "agy",
        surface: "terminal-borrowed",
        permission_preset: "full-access",
        requests: "wait",
      })
    ).kind,
  ).toBe("error");
  await client.close();
  expect((await client.here.thread_send({ thread, message: "no" })).kind).toBe("error");
  expect(ok(await client.here.thread_read({ thread })).thread.terminal_ref).toBeUndefined();
  expect(sent).toEqual([]);
  await grant.release();
});

test("borrowing requires an idle, verified terminal and the host's full permission ceiling", async () => {
  const { base, borrow, select, selected, sent } = fixture();
  for (const state of ["working", "blocked", "error"]) {
    select({ ...selected, terminal: { ...selected.terminal, status: { state } } });
    await expect(borrow()).rejects.toThrow("selected conversation");
  }
  select(selected);
  setCeilings(base, JSON.stringify({ preset_ceiling: "read-only" }));
  await expect(borrow()).rejects.toThrow();
  expect(sent).toEqual([]);
});

test("a changed conversation, process, core or harness revokes the grant even if it later returns", async () => {
  const { borrow, client, select, selected, sent } = fixture();
  for (const replacement of [
    { ...selected, conversation: "different" },
    { ...selected, terminal: { ...selected.terminal, pid: 701 } },
    { ...selected, core_id: "two" },
    { ...selected, harness: "claude" as const },
    undefined,
  ]) {
    const { thread, release } = await borrow();
    select(replacement);
    ok(await client.here.thread_send({ thread, message: "review" }));
    const read = ok(await client.here.thread_read({ thread, wait_ms: 5000 }));
    expect(read.turn?.status).toBe("error");
    expect(read.thread.terminal_ref).toBeUndefined();
    select(selected);
    expect((await client.here.thread_send({ thread, message: "retry" })).kind).toBe("error");
    await release();
  }
  expect(sent).toEqual([]);
});

test("release waits for the old writer and prevents a queued follow-up from reaching the PTY", async () => {
  const { client, owner, borrow, sent } = fixture();
  const started = Promise.withResolvers<AbortSignal>();
  const drained = Promise.withResolvers<void>();
  owner.dispatch = async ({ message, signal }) => {
    sent.push(message);
    started.resolve(signal);
    await drained.promise;
    return "old answer";
  };
  const { thread, release } = await borrow();
  ok(await client.here.thread_send({ thread, message: "first" }));
  const signal = await started.promise;
  ok(await client.here.thread_send({ thread, message: "second" }));
  let finished = false;
  const released = release().then((result) => {
    finished = true;
    return result;
  });
  expect(signal.aborted).toBe(true);
  expect((await client.here.thread_send({ thread, message: "third" })).kind).toBe("error");
  expect(finished).toBe(false);
  drained.resolve();
  expect(ok(await released).closed).toBe(true);
  expect(sent).toEqual(["first"]);
});

test("an uncertain delivery revokes the writer and keeps callback errors out of the result", async () => {
  const { client, owner, borrow, sent } = fixture();
  owner.dispatch = async ({ message }) => {
    sent.push(message);
    throw new Error("private detail");
  };
  const { thread, release } = await borrow();
  ok(await client.here.thread_send({ thread, message: "first" }));
  const read = ok(await client.here.thread_read({ thread, wait_ms: 5000 }));
  expect(read.turn?.status).toBe("error");
  expect(read.turn?.error).toContain("Delivery unknown");
  expect(JSON.stringify(read)).not.toContain("private detail");
  expect((await client.here.thread_send({ thread, message: "retry" })).kind).toBe("error");
  expect(sent).toEqual(["first"]);
  await release();
});

test("force close signals the owner without sending a native interrupt or launching a process", async () => {
  const { borrow, client, owner, sent } = fixture();
  const entered = Promise.withResolvers<void>();
  owner.dispatch = async ({ message, signal }) => {
    sent.push(message);
    entered.resolve();
    if (!signal.aborted)
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    return "stop";
  };
  const { thread } = await borrow();
  ok(await client.here.thread_send({ thread, message: "observe" }));
  await entered.promise;
  expect(ok(await client.here.thread_close({ thread, force: true })).closed).toBe(true);
  expect(sent).toEqual(["observe"]);
  expect(ok(await client.here.thread_read({ thread })).thread.terminal_ref).toBeUndefined();
});

test("a busy worker at dispatch never receives a key and cannot take a queued retry", async () => {
  const { borrow, client, sent, selected, select } = fixture();
  const lease = await borrow();
  const { thread } = lease;
  select({
    ...selected,
    terminal: { ...selected.terminal, status: { state: "blocked", kind: "permission" } },
  });
  ok(await client.here.thread_send({ thread, message: "no" }));
  const failed = ok(await client.here.thread_read({ thread, wait_ms: 5000 }));
  expect(failed.turn?.status).toBe("error");
  expect(failed.thread.terminal_ref).toBeUndefined();
  select(selected);
  expect((await client.here.thread_send({ thread, message: "no retry" })).kind).toBe("error");
  expect(sent).toEqual([]);
  await lease.release();
});

test("a conversation switch while dispatch is pending suppresses the wrong reply", async () => {
  const { borrow, client, owner, selected, select } = fixture();
  owner.dispatch = async () => {
    select({ ...selected, conversation: "a different one" });
    return "unrelated answer";
  };
  const { thread, release } = await borrow();
  ok(await client.here.thread_send({ thread, message: "one" }));
  const read = ok(await client.here.thread_read({ thread, wait_ms: 5000 }));
  expect(read.turn?.status).toBe("error");
  expect(JSON.stringify(read)).not.toContain("unrelated answer");
  expect(read.thread.terminal_ref).toBeUndefined();
  await release();
});

test("queued work rechecks the owner's policy at dispatch", async () => {
  const { base, borrow, client, owner, sent } = fixture();
  const start = Promise.withResolvers<void>();
  const end = Promise.withResolvers<void>();
  owner.dispatch = async ({ message }) => {
    sent.push(message);
    start.resolve();
    await end.promise;
    return "done";
  };
  const lease = await borrow();
  const { thread } = lease;
  ok(await client.here.thread_send({ thread, message: "first" }));
  await start.promise;
  ok(await client.here.thread_send({ thread, message: "second" }));
  setCeilings(base, JSON.stringify({ preset_ceiling: "read-only" }));
  end.resolve();
  const result = ok(await client.here.thread_read({ thread, wait_ms: 5000 }));
  expect(result.turn?.status).toBe("error");
  expect(sent).toEqual(["first"]);
  await lease.release();
});
