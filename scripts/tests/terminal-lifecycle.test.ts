import { expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KIT_ENV } from "../src/conformance/protocol.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { makeRig } from "./support/rig.ts";
import { endProcess, seenToExit } from "./support/rig-runners.ts";

const fixture = () => {
  const previousRecord = process.env[KIT_ENV.record];
  const rig = makeRig();
  const control = mkdtempSync(join(tmpdir(), "fake-terminal-"));
  const hc = join(control, "hc");
  symlinkSync(join(import.meta.dir, "support", "fake-reach.sh"), hc);
  const token = `terminal-${crypto.randomUUID()}`;
  const ready = join(control, "runner.pid");
  const bin = join(control, "bin");
  mkdirSync(bin);
  const brokenPs = (script: string): void =>
    writeFileSync(join(bin, "ps"), script, { mode: 0o755 });
  const start = (name: string, broken = false) =>
    Bun.spawn(
      [
        hc,
        "run",
        "--bg",
        "--",
        process.execPath,
        "-e",
        // The marker appears complete or not at all: a reader never sees an empty PID.
        "const fs = require('node:fs'); fs.writeFileSync(process.argv[1] + '.tmp', String(process.pid)); fs.renameSync(process.argv[1] + '.tmp', process.argv[1]); setInterval(() => {}, 60000)",
        `${ready}.${name}`,
        token,
      ],
      {
        env: {
          ...process.env,
          PATH: `${broken ? `${bin}:` : ""}${process.env["PATH"] ?? ""}`,
        },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      },
    );
  const cleanup = () => {
    // A RED run can leave an unrecorded runner. The random token belongs only to this fixture.
    const pids = Bun.spawnSync(["pgrep", "-f", token]).stdout.toString().match(/\d+/g) ?? [];
    for (const pid of pids) endProcess(Number(pid));
    try {
      if (existsSync(rig.base)) {
        chmodSync(rig.base, 0o700);
        rmSync(rig.base, { recursive: true, force: true });
      }
      rmSync(control, { recursive: true, force: true });
    } finally {
      if (previousRecord === undefined) delete process.env[KIT_ENV.record];
      else process.env[KIT_ENV.record] = previousRecord;
    }
  };
  return { rig, control, ready, start, brokenPs, cleanup };
};

for (const overlap of [false, true]) {
  test(`dispose cannot leave a launch held before its record running (overlap: ${overlap})`, async () => {
    const { rig, control, ready, start, brokenPs, cleanup } = fixture();
    const waiting = join(control, "ps-waiting");
    const gate = join(control, "ps-gate");
    expect(Bun.spawnSync(["mkfifo", gate]).exitCode).toBe(0);
    const release = openSync(gate, constants.O_RDWR | constants.O_NONBLOCK);
    brokenPs(`#!/bin/sh\n: > "${waiting}"\nread -r release < "${gate}"\nexec /bin/ps "$@"\n`);
    const first = start("first", true);
    try {
      expect(await waitForFile(waiting, 3000)).toBe(true);
      let second: number | undefined;
      if (overlap) {
        expect(await start("second").exited).toBe(0);
        expect(await waitForFile(`${ready}.second`, 3000)).toBe(true);
        second = Number(readFileSync(`${ready}.second`, "utf8"));
      }
      rig.dispose();
      expect(existsSync(rig.base)).toBe(false);
      expect(existsSync(`${ready}.first`)).toBe(false);
      if (second !== undefined) expect(seenToExit(second)).toBe(true);
    } finally {
      writeSync(release, "release\n");
      await first.exited;
      closeSync(release);
      cleanup();
    }
    expect(first.exitCode).not.toBe(0);
  });
}

test("a terminal cannot start when writing its PID record is denied", async () => {
  const { rig, ready, start, brokenPs, cleanup } = fixture();
  const record = process.env[KIT_ENV.record] ?? "";
  // Deny the write at the start-time lookup, after the launch command has entered.
  writeFileSync(record, "", { mode: 0o400 });
  brokenPs(`#!/bin/sh\nchmod -R a-w "${rig.base}"\nexec /bin/ps "$@"\n`);
  try {
    const code = await start("denied", true).exited;
    if (code === 0) expect(await waitForFile(`${ready}.denied`, 3000)).toBe(false);
    expect(code).not.toBe(0);
    expect(existsSync(`${ready}.denied`)).toBe(false);
    chmodSync(rig.base, 0o700);
    rig.dispose();
    expect(existsSync(rig.base)).toBe(false);
  } finally {
    cleanup();
  }
});

test('a live terminal whose start lookup prints "?" and fails keeps the rig folder', async () => {
  const { rig, ready, start, brokenPs, cleanup } = fixture();
  brokenPs("#!/bin/sh\nprintf '?\\n'\nexit 1\n");
  try {
    expect(await start("unknown", true).exited).toBe(0);
    const marker = `${ready}.unknown`;
    expect(await waitForFile(marker, 3000)).toBe(true);
    const pid = Number(readFileSync(marker, "utf8"));
    expect(() => rig.dispose()).toThrow(String(pid));
    expect(existsSync(rig.base)).toBe(true);
  } finally {
    cleanup();
  }
});
