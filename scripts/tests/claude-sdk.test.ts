import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Refusal } from "../src/core/primitives/result.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { surfacesOf } from "../src/driver-kit/surfaces.ts";
import { driver as claude } from "../src/drivers/claude.ts";
import { importSdk, SDK_ENV, UnsupportedSdk } from "../src/drivers/claude-sdk/load.ts";
import { accountOf, sdkSurface } from "../src/drivers/claude-sdk/surface.ts";
import { FAKE_SDK, makeRig, type Rig } from "./support/fake-claude-sdk/rig.ts";

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  await rig.dispose();
});

const hostWith = (folder: string) => ({
  env: { [SDK_ENV]: folder },
  home: rig.base,
  which: () => undefined,
});

test("claude offers the Agent SDK first, then print mode and both terminals", () => {
  expect(surfacesOf(claude(kit)).map((surface) => surface.id)).toEqual([
    "sdk",
    "print",
    "terminal",
    "terminal-interactive",
  ]);
});

test("a Bash request under read-only reaches the table in default mode and is declined", async () => {
  const conversation = sdkSurface().open(rig.thread("read-only", { FAKE_CLAUDE_SDK_ASK: "Bash" }));
  const turn = rig.io();

  const outcome = await conversation.run(
    { turn_id: "t0001", message: "run something", model: "opus" },
    turn.io,
  );
  turn.close();
  await conversation.close();

  expect(outcome.status).toBe("success");
  expect(rig.launches().join("\n")).toContain("--permission-mode=default");
  expect(turn.events).toContainEqual({ type: "notice", text: "declined command (read-only)" });
});

test("an interrupt while the SDK loads sends no prompt", async () => {
  const stop = new AbortController();
  const conversation = sdkSurface(async (dir) => {
    stop.abort();
    return importSdk(dir);
  }).open(rig.thread("full-access"));
  const turn = rig.io(stop.signal);

  const outcome = await conversation.run(
    { turn_id: "t0001", message: "never sent", model: "opus" },
    turn.io,
  );
  turn.close();
  await conversation.close();

  expect(outcome.status).toBe("interrupted");
  expect(rig.stdin().filter((line) => line.includes("never sent"))).toEqual([]);
});

test("each turn on one conversation is charged its own cost, not the process total", async () => {
  const conversation = sdkSurface().open(rig.thread("full-access"));
  const costs: (number | undefined)[] = [];

  for (const message of ["one", "two"]) {
    const turn = rig.io();
    costs.push(
      (await conversation.run({ turn_id: message, message, model: "opus" }, turn.io)).cost_usd,
    );
    turn.close();
  }
  await conversation.close();

  expect(rig.launches()).toHaveLength(1);
  expect(costs).toEqual([0.001, 0.001]);
});

test("without the package the surface is unusable with the install command as next action", async () => {
  const empty = join(rig.base, "empty");
  mkdirSync(empty);

  const usable = await sdkSurface().usable?.(hostWith(empty), empty, { env_given: false });

  expect(usable).toMatchObject({ ok: false, reason: "sdk_not_installed" });
  expect(usable?.ok === false ? usable.next_action : "").toContain(
    "bun add --cwd ~/.config/fap-drivers @anthropic-ai/claude-agent-sdk@",
  );
});

test("a package that is not the SDK is unusable, and the real one is usable", async () => {
  const other = join(rig.base, "other");
  mkdirSync(other);
  writeFileSync(
    join(other, "package.json"),
    JSON.stringify({ name: "other", version: "0.3.332", main: "index.ts" }),
  );
  writeFileSync(join(other, "index.ts"), "export const query = 1;\n");

  const wrong = await sdkSurface().usable?.(hostWith(other), other, { env_given: false });
  const right = await sdkSurface().usable?.(hostWith(FAKE_SDK), FAKE_SDK, { env_given: false });

  expect(wrong).toMatchObject({ ok: false, reason: "sdk_unusable" });
  expect(right).toEqual({ ok: true });
});

test("a package whose entry went away after a good load is unusable, and an entry fixed in place is usable", async () => {
  const pkg = join(rig.base, "moving");
  mkdirSync(pkg);
  const entry = join(pkg, "sdk.ts");
  const reexport = `export * from ${JSON.stringify(join(FAKE_SDK, "sdk.ts"))};\n`;
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name: "sdk", version: "0.3.332", main: "sdk.ts" }),
  );
  writeFileSync(entry, reexport);
  const usable = () => sdkSurface().usable?.(hostWith(pkg), pkg, { env_given: false });

  const good = await usable();
  rmSync(entry);
  const gone = await usable();
  writeFileSync(entry, "export const query = 1;\n");
  const wrong = await usable();
  writeFileSync(entry, reexport);
  const fixed = await usable();

  expect([good?.ok, gone?.ok, wrong?.ok, fixed?.ok]).toEqual([true, false, false, true]);
});

test("a package outside the supported range is unusable with its version named, before any turn", async () => {
  const old = join(rig.base, "old");
  mkdirSync(old);
  writeFileSync(
    join(old, "package.json"),
    JSON.stringify({ name: "sdk", version: "0.2.9", main: "sdk.ts" }),
  );
  writeFileSync(
    join(old, "sdk.ts"),
    `export * from ${JSON.stringify(join(FAKE_SDK, "sdk.ts"))};\n`,
  );

  const usable = await sdkSurface().usable?.(hostWith(old), old, { env_given: false });

  expect(usable).toMatchObject({ ok: false, reason: "sdk_version_unsupported" });
  expect(usable?.ok === false ? usable.next_action : "").toContain("0.2.9");
});

test("a module the entry imports that went missing makes the package unusable", async () => {
  const pkg = join(rig.base, "split");
  mkdirSync(pkg);
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name: "sdk", version: "0.3.332", main: "sdk.ts" }),
  );
  writeFileSync(join(pkg, "sdk.ts"), 'export * from "./api.ts";\n');
  writeFileSync(
    join(pkg, "api.ts"),
    `export * from ${JSON.stringify(join(FAKE_SDK, "sdk.ts"))};\n`,
  );
  const usable = () => sdkSurface().usable?.(hostWith(pkg), pkg, { env_given: false });

  const whole = await usable();
  rmSync(join(pkg, "api.ts"));
  const broken = await usable();

  expect(whole).toEqual({ ok: true });
  expect(broken).toMatchObject({ ok: false, reason: "sdk_unusable" });
});

test("a runner refuses a package that left the supported range after its thread was created", async () => {
  const pkg = join(rig.base, "bumped");
  mkdirSync(pkg);
  writeFileSync(
    join(pkg, "sdk.ts"),
    `export * from ${JSON.stringify(join(FAKE_SDK, "sdk.ts"))};\n`,
  );
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name: "sdk", version: "0.4.0", main: "sdk.ts" }),
  );

  const refused = await importSdk(pkg).then(
    () => undefined,
    (error: unknown) => error,
  );

  expect(refused).toBeInstanceOf(UnsupportedSdk);
});

test("the load check starts the bun it is given, not the calling process's executable", async () => {
  const marker = join(rig.base, "started-by");
  const bun = join(rig.base, "bun-shim");
  writeFileSync(
    bun,
    `#!/bin/sh\necho "$0" > ${JSON.stringify(marker)}\nexec ${JSON.stringify(Bun.which("bun") ?? "bun")} "$@"\n`,
  );
  chmodSync(bun, 0o755);

  const usable = await sdkSurface(importSdk, () => bun).usable?.(hostWith(FAKE_SDK), FAKE_SDK, {
    env_given: false,
  });

  expect(usable).toEqual({ ok: true });
  expect(readFileSync(marker, "utf8").trim()).toBe(bun);
});

test("no bun to start leaves the surface unusable with a next action, not an error", async () => {
  const none = () => {
    throw new Refusal("unsupported", "No bun binary on PATH.", { next_action: "Put Bun on PATH." });
  };

  const usable = await sdkSurface(importSdk, none).usable?.(hostWith(FAKE_SDK), FAKE_SDK, {
    env_given: false,
  });

  expect(usable).toMatchObject({ ok: false, reason: "sdk_unusable" });
  expect(usable?.ok === false ? usable.next_action : "").toContain("Put Bun on PATH.");
});

test.each([
  [
    { apiKeySource: "ANTHROPIC_API_KEY", tokenSource: "none" },
    { signed_in: true, kind: "api_key" },
  ],
  [
    { apiKeySource: "none", tokenSource: "claude.ai" },
    { signed_in: true, kind: "oauth" },
  ],
  [{ apiKeySource: "none", tokenSource: "none" }, { signed_in: false }],
] as const)("accountInfo %o reads as %o", (info, account) => {
  expect(accountOf(info)).toMatchObject(account);
});
