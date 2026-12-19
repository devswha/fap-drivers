import { expect, test } from "bun:test";
import { APPROVAL_KINDS, approvalNotice, decide } from "../src/driver-kit/approvals.ts";
import { capabilitiesProblem, PRESETS } from "../src/driver-kit/capabilities.ts";

const table = () =>
  Object.fromEntries(
    PRESETS.map((preset) => [
      preset,
      Object.fromEntries(APPROVAL_KINDS.map((kind) => [kind, decide(preset, kind)])),
    ]),
  );

test("each preset answers each request kind from one table", () => {
  expect(table()).toEqual({
    "full-access": {
      command: "allow",
      file_change: "allow",
      permission: "allow",
      question: "decline",
      other: "allow",
    },
    auto: {
      command: "decline",
      file_change: "decline",
      permission: "decline",
      question: "decline",
      other: "decline",
    },
    "accept-edits": {
      command: "decline",
      file_change: "allow",
      permission: "decline",
      question: "decline",
      other: "decline",
    },
    "read-only": {
      command: "decline",
      file_change: "decline",
      permission: "decline",
      question: "decline",
      other: "decline",
    },
  });
});

test("the notice names the decision, the kind and the preset", () => {
  expect(approvalNotice("read-only", "command", "decline")).toBe("declined command (read-only)");
  expect(approvalNotice("accept-edits", "file_change", "allow")).toBe(
    "allowed file_change (accept-edits)",
  );
});

const base = {
  steer: false,
  resume: true,
  fork: false,
  structured_output: "prompted",
  usage: "tokens",
  presets: ["full-access"],
  reasoning: [],
  handover: "index",
  models: "free",
  placement: "local",
};

test("a kind with no allow form says so in its notice", () => {
  expect(approvalNotice("full-access", "other", "decline", true)).toBe(
    "declined other (full-access): no allow form",
  );
});

test("account and live_reconfigure are optional booleans", () => {
  expect(capabilitiesProblem(base)).toBeUndefined();
  expect(capabilitiesProblem({ ...base, account: true, live_reconfigure: false })).toBeUndefined();
  expect(capabilitiesProblem({ ...base, account: "yes" })).toBe(
    "capabilities.account is not absent or a boolean",
  );
  expect(capabilitiesProblem({ ...base, live_reconfigure: 1 })).toBe(
    "capabilities.live_reconfigure is not absent or a boolean",
  );
});
