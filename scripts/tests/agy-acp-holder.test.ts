import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessEvent } from "../src/driver-kit/contract.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { driver, tuiHolding } from "../src/drivers/agy-acp.ts";
import { acpEngine, ioWith, methods, SESSION, THREAD, turn } from "./support/acp-engine.ts";
import { scriptedChild } from "./support/scripted-rpc.ts";

// agy's TUI and agy acp each write the whole conversation, so the one that writes last drops the
// other's turns. A turn on a conversation an `agy` TUI holds open must not start.
const scratch = mkdtempSync(join(tmpdir(), "agy-acp-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("a turn refuses to start while an agy TUI holds the conversation open", async () => {
  const fakeAgy = join(scratch, "agy");
  writeFileSync(fakeAgy, "#!/bin/sh\nsleep 30\n:\n");
  chmodSync(fakeAgy, 0o755);
  const tui = Bun.spawn([fakeAgy, "--conversation", SESSION], { stdout: "ignore" });
  try {
    const child = scriptedChild(acpEngine({ turn: () => ({ stopReason: "end_turn" }) }));
    const outcome = await driver(kit)
      .open({ ...THREAD, session: { id: SESSION } })
      .run(turn("go"), ioWith(child, []));

    expect(outcome).toMatchObject({
      status: "error",
      error: expect.stringContaining(`pid ${tui.pid}`),
    });
    expect(methods(child)).not.toContain("session/prompt");
  } finally {
    tui.kill();
    await tui.exited;
  }
});

test("a TUI opened between two turns of one runner stops the second and the ACP child", async () => {
  const fakeAgy = join(scratch, "agy");
  writeFileSync(fakeAgy, "#!/bin/sh\nsleep 30\n:\n");
  chmodSync(fakeAgy, 0o755);
  const child = scriptedChild(acpEngine({ turn: () => ({ stopReason: "end_turn" }) }));
  const conversation = driver(kit).open(THREAD);
  expect((await conversation.run(turn("one"), ioWith(child, []))).status).toBe("success");

  const tui = Bun.spawn([fakeAgy, "--conversation", SESSION], { stdout: "ignore" });
  try {
    const second = await conversation.run(turn("two"), ioWith(child, []));

    expect(second).toMatchObject({
      status: "error",
      error: expect.stringContaining(`pid ${tui.pid}`),
    });
    expect(methods(child).filter((method) => method === "session/prompt")).toHaveLength(1);
    expect(await child.handle.exited).toEqual({ code: 0, signal: null });
  } finally {
    tui.kill();
    await tui.exited;
  }
});

test("a process list that cannot be read stops the turn: a TUI could hold the conversation unseen", async () => {
  const bin = join(scratch, "failing-ps");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "ps"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(bin, "ps"), 0o755);
  const child = scriptedChild(acpEngine({ turn: () => ({ stopReason: "end_turn" }) }));
  const outcome = await driver(kit)
    .open({ ...THREAD, session: { id: SESSION }, env: { PATH: bin } })
    .run(turn("go"), ioWith(child, []));

  expect(outcome).toMatchObject({
    status: "error",
    error: expect.stringContaining("cannot check for an agy TUI"),
  });
  expect(methods(child)).toEqual([]);
});

test("a TUI opened while a turn runs is named in a notice of that turn, and the child is stopped", async () => {
  const fakeAgy = join(scratch, "agy");
  writeFileSync(fakeAgy, "#!/bin/sh\nsleep 30\n:\n");
  chmodSync(fakeAgy, 0o755);
  let tui: Bun.Subprocess | undefined;
  const child = scriptedChild(
    acpEngine({
      turn: () => {
        tui = Bun.spawn([fakeAgy, "--conversation", SESSION], { stdout: "ignore" });
        return { stopReason: "end_turn" };
      },
    }),
  );
  const events: HarnessEvent[] = [];
  try {
    const outcome = await driver(kit).open(THREAD).run(turn("go"), ioWith(child, events));

    expect(outcome.status).toBe("success");
    expect(events).toContainEqual({
      type: "notice",
      text: expect.stringContaining("this turn may be missing from it"),
    });
    expect(await child.handle.exited).toEqual({ code: 0, signal: null });
  } finally {
    tui?.kill();
    await tui?.exited;
  }
});

test.each([
  [`agy --conversation ${SESSION}`, true],
  [`/home/u/.local/bin/agy -r ${SESSION} --model x`, true],
  [`agy --resume=${SESSION}`, true],
  [`/bin/sh /tmp/x/agy --conversation ${SESSION}`, true],
  [`agy acp --conversation ${SESSION}`, false],
  [`agy --conversation other-session`, false],
  [`vim notes-${SESSION}.md`, false],
])("tuiHolding reads %j as %p", (line, held) => {
  expect(tuiHolding(`  4242 ${line}\n`, SESSION)).toEqual(held ? [4242] : []);
});
