import { expect, test } from "bun:test";
import { identify, type Identity, type Liveness } from "../src/core/process/process-identity.ts";

// `ps -o lstart` of an instant read as wall-clock fields: "Mon Nov 23 10:00:00 2026".
const lstart = (ms: number): string => {
  const at = new Date(ms);
  const day = at.toUTCString().slice(0, 3);
  const month = at.toUTCString().slice(8, 11);
  const time = at.toISOString().slice(11, 19);
  return `${day} ${month} ${String(at.getUTCDate()).padStart(2, " ")} ${time} ${at.getUTCFullYear()}`;
};
const AT = Date.UTC(2026, 10, 23, 10, 0, 0);
const HOUR = 3_600_000;
const BOOT = "boot:0b7c2f9e-5d4a-4c11-9a77-2f3e8d1c6b40";

// One shape of each kind a record or a reading may take; `undefined` is a missing value.
const shapes: Readonly<Record<string, string | undefined>> = {
  boot: `${BOOT}:1200`,
  utc: `utc:${lstart(AT)}`,
  legacy: lstart(AT),
  never: "never",
  "boot:never": "boot:never",
  "utc:never": "utc:never",
  garbage: "not a start",
  impossible: "Mon Feb 31 10:00:00 2026",
  missing: undefined,
  "boot:never:42": "boot:never:42",
  "boot tick 2^64": `${BOOT}:18446744073709551616`,
  "boot extra segment": `${BOOT}:1200:7`,
  "boot negative tick": `${BOOT}:-5`,
  "boot float tick": `${BOOT}:12.5`,
  "boot id no uuid": "boot:not-a-uuid:1200",
  "utc year 0070": "utc:Thu Jan  1 00:00:00 0070",
  "legacy year 0070": "Thu Jan  1 00:00:00 0070",
  "utc year 9999": "utc:Fri Dec 31 23:59:59 9999",
};
const valid = new Set(["boot", "utc", "legacy"]);

// A live pid whose start reads as `read`.
const reading = (read: string | undefined): Liveness => ({
  alive: () => true,
  startedAt: () => Promise.resolve(read),
  now: Date.now,
});
const verdict = (read: string | undefined, recorded: string | undefined): Promise<Identity> =>
  identify(4242, recorded, reading(read));

// Only two valid starts of one kind decide: equal is the same process. Every other pair, whatever
// its prefix or payload, leaves the live pid unknown.
test("a live pid is the same only for an equal valid start, and unknown for every other pair", async () => {
  const names = Object.keys(shapes);
  const rows = names.flatMap((read) => names.map((recorded) => ({ read, recorded })));
  const seen = await Promise.all(
    rows.map(async ({ read, recorded }) => ({
      pair: `${read} read, ${recorded} recorded`,
      identity: await verdict(shapes[read], shapes[recorded]),
    })),
  );

  expect(rows).toHaveLength(18 * 18);
  expect(seen).toEqual(
    rows.map(({ read, recorded }) => ({
      pair: `${read} read, ${recorded} recorded`,
      identity: read === recorded && valid.has(read) ? "same" : "unknown",
    })),
  );
});

// Two valid starts of one kind that differ beyond the kind's tolerance (none for a kernel or a UTC
// start, any zone spread for a local-time one) are two processes; within it, nothing is decided.
test("only two valid starts of one kind differing beyond tolerance show a reused pid", async () => {
  const pairs: ReadonlyArray<readonly [string, string, Identity]> = [
    [`${BOOT}:1201`, `${BOOT}:1200`, "gone"],
    ["boot:7d1e4b2a-0c9f-4e3d-8b21-5a6f7e8d9c01:1200", `${BOOT}:1200`, "gone"],
    [`utc:${lstart(AT + 1000)}`, `utc:${lstart(AT)}`, "gone"],
    [lstart(AT + 30 * HOUR), lstart(AT), "gone"],
    [lstart(AT - 30 * HOUR), lstart(AT), "gone"],
    [lstart(AT + 5 * HOUR), lstart(AT), "unknown"],
    [lstart(AT + 30 * HOUR), "Mon Feb 31 10:00:00 2026", "unknown"],
    [`utc:${lstart(AT + 30 * HOUR)}`, "utc:Mon Feb 31 10:00:00 2026", "unknown"],
    [`utc:${lstart(AT + 30 * HOUR)}`, lstart(AT), "unknown"],
  ];

  const seen = await Promise.all(pairs.map(([read, recorded]) => verdict(read, recorded)));

  expect(seen).toEqual(pairs.map(([, , identity]) => identity));
});
