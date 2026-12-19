import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identify, processStart } from "../src/core/process/process-identity.ts";

// A writer's identity is recorded once and compared on every later read, by whoever reads it.
// The machine's zone may change in between (a TZ change, a different TZ in the reader's env);
// that is not a different process. The `ps` here takes the zone a reader's env names, or the
// machine's (the file `zone`) when the reader names none, as the real one does.

const saved = { PATH: process.env["PATH"], TZ: process.env["TZ"] };
let base: string | undefined;
let sleeper: ReturnType<typeof Bun.spawn> | undefined;

afterEach(async () => {
  sleeper?.kill("SIGKILL");
  await sleeper?.exited;
  sleeper = undefined;
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  if (base !== undefined) rmSync(base, { recursive: true, force: true });
  base = undefined;
});

const zonedPs = (dir: string, zone: string): void => {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const script = [
    "#!/bin/sh",
    'for real in /bin/ps /usr/bin/ps; do [ -x "$real" ] && break; done',
    `[ -n "$TZ" ] || TZ="$(cat '${zone}')"`,
    "export TZ",
    'exec "$real" "$@"',
  ].join("\n");
  writeFileSync(join(bin, "ps"), `${script}\n`);
  chmodSync(join(bin, "ps"), 0o755);
  process.env["PATH"] = `${bin}:${saved.PATH ?? "/bin:/usr/bin"}`;
};

test("a live process stays the same process when the zone changes between reads", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-zone-")));
  base = dir;
  const zone = join(dir, "zone");
  writeFileSync(zone, "UTC0");
  zonedPs(dir, zone);
  process.env["TZ"] = "UTC0";
  sleeper = Bun.spawn(["sleep", "600"], { stdout: "ignore", stderr: "ignore" });
  const recorded = await processStart(sleeper.pid);

  writeFileSync(zone, "KST-9");
  process.env["TZ"] = "KST-9";

  expect(recorded).toBeString();
  expect(await identify(sleeper.pid, recorded)).toBe("same");
}, 10_000);

// A start an earlier version recorded in local time is compared with a reading of the same kind:
// a difference within any zone offset (±14 h) may be the machine's zone changing and proves
// nothing; one beyond it is another process; a reading that cannot be taken proves nothing.
test("a local-time start differing beyond any zone offset is another process, within it unknown", async () => {
  const now = "Fri Nov 27 03:00:00 2026";
  const live = { alive: () => true, startedAt: () => Promise.resolve(now), now: Date.now };
  const blind = { ...live, startedAt: () => Promise.resolve(undefined) };

  const answers = [
    await identify(1, "Thu Jan  1 00:00:00 1970", live),
    await identify(1, "Fri Nov 27 12:00:00 2026", live),
    await identify(1, "Thu Jan  1 00:00:00 1970", blind),
  ];

  expect(answers).toEqual(["gone", "unknown", "unknown"]);
});
