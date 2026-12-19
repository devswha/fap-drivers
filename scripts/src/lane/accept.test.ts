import { expect, test } from "bun:test";
import { parseReport, type Check, type Report } from "../handover/report.ts";
import { laneAccept } from "./accept.ts";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const HEAD = "7aac92a";

const check = (over: Partial<Check> = {}): Check => ({
  command: "bun test",
  exit_code: 0,
  ran: 12,
  failed: 0,
  input_hash: HEAD,
  valid_until: "2026-12-01T11:00:00Z",
  ...over,
});

type Measured = Extract<Report, { readonly commands: readonly Check[] }>;

const report = (over: Partial<Check> = {}): Measured => ({
  status: "delivered",
  summary: "done the work",
  files_changed: [],
  commands: [check(over)],
  screenshots: [],
  deviations: [],
  unverified: [],
});

test("a delivered report whose checks ran, passed, on this input, still valid, is accepted", () => {
  expect(laneAccept(report(), NOW, HEAD)).toEqual({ verdict: "accepted" });
});

test("exit 0 with nothing run is not a pass", () => {
  expect(laneAccept(report({ ran: 0 }), NOW, HEAD)).toEqual({
    verdict: "nothing_ran",
    command: "bun test",
  });
});

test("a check past its valid_until on the injected clock has expired", () => {
  expect(laneAccept(report({ valid_until: "2026-12-01T09:59:59Z" }), NOW, HEAD)).toEqual({
    verdict: "check_expired",
    command: "bun test",
  });
  expect(laneAccept(report({ valid_until: "soon" }), NOW, HEAD).verdict).toBe("check_expired");
});

test("a check of an input that has since changed is discarded", () => {
  expect(laneAccept(report(), NOW, "b1c2d3e").verdict).toBe("input_changed");
});

test("a failed check is refused before anything else is looked at", () => {
  expect(laneAccept(report({ exit_code: 1, ran: 0 }), NOW, "other").verdict).toBe("check_failed");
  expect(laneAccept(report({ failed: 2 }), NOW, HEAD).verdict).toBe("check_failed");
});

test("partial, blocked and a report without commands are not done", () => {
  expect(laneAccept({ ...report(), status: "partial" }, NOW, HEAD)).toEqual({
    verdict: "not_delivered",
  });
  expect(laneAccept({ ...report(), status: "blocked" }, NOW, HEAD).verdict).toBe("not_delivered");
  expect(laneAccept({ ...report(), commands: [] }, NOW, HEAD).verdict).toBe("nothing_ran");
});

test("a version 1 report reads as status unknown and is never accepted", () => {
  const v1 = parseReport({
    summary: "old skill",
    files_changed: [],
    commands: [{ command: "bun test", exit_code: 0 }],
    screenshots: [],
    deviations: [],
    unverified: [],
  });
  expect(v1?.status).toBe("unknown");
  expect(v1 === undefined ? undefined : laneAccept(v1, NOW, HEAD)).toEqual({
    verdict: "not_delivered",
  });
});

// A worker cannot say done: `bun check` fails this file the day "done" becomes a report status.
const workerCannotSayDone: [Extract<Report["status"], "done">] extends [never] ? true : false =
  true;

test("a report that says done does not type and does not parse", () => {
  expect(workerCannotSayDone).toBe(true);
  expect(parseReport({ ...report(), status: "done" })).toBeUndefined();
});

test("negative or fractional counts and a zone-less valid_until do not parse (QA-HARNESS-5, -12)", () => {
  for (const bad of [
    { ran: -1 },
    { ran: 0.5 },
    { failed: -3 },
    { valid_until: "2026-12-01T13:30:00" },
  ]) {
    expect(
      parseReport({ ...report(), commands: [check(bad)] }),
      JSON.stringify(bad),
    ).toBeUndefined();
  }
  expect(
    parseReport({ ...report(), commands: [check({ valid_until: "2026-12-01T13:30:00+09:00" })] }),
  ).toBeDefined();
});

test("a valid_until more than a week ahead is no promise: check_expired (QA-HARNESS-12)", () => {
  expect(
    laneAccept(report({ valid_until: "+275760-09-13T00:00:00.000Z" }), NOW, HEAD).verdict,
  ).toBe("check_expired");
  expect(laneAccept(report({ valid_until: "2026-12-09T10:00:00Z" }), NOW, HEAD).verdict).toBe(
    "check_expired",
  );
});
