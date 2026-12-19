import { expect, test } from "bun:test";
import { isRecord } from "../src/core/files.ts";
import { approvalNotice, decide } from "../src/driver/approvals.ts";
import { PRESETS } from "../src/driver/capabilities.ts";
import type { Frame } from "../src/driver/specs.ts";
import { accountOf } from "../src/drivers/codex-app/surfaces.ts";
import { answerFor } from "../src/drivers/codex-app/wire.ts";

const KINDS = ["command", "file_change", "permission", "question"] as const;
const METHODS: Readonly<Record<(typeof KINDS)[number], string>> = {
  command: "item/commandExecution/requestApproval",
  file_change: "item/fileChange/requestApproval",
  permission: "item/permissions/requestApproval",
  question: "item/tool/requestUserInput",
};

// What the reply lets codex do, read from its wire shape alone; a reply of no known shape is no
// answer at all.
const allows = (reply: Frame | undefined): boolean | undefined => {
  if (!isRecord(reply?.["result"])) return undefined;
  const result = reply["result"];
  if ("decision" in result) return result["decision"] === "accept";
  if (isRecord(result["permissions"])) return Object.keys(result["permissions"]).length > 0;
  if (isRecord(result["answers"])) return Object.keys(result["answers"]).length > 0;
  return undefined;
};

test("every preset answers each approval kind as the table decides, in that request's own shape", () => {
  const asked = { network: { enabled: true }, fileSystem: null };
  const answers = PRESETS.flatMap((preset) =>
    KINDS.map((kind) => ({
      preset,
      kind,
      allowed: allows(
        answerFor(preset)({ id: 1, method: METHODS[kind], params: { permissions: asked } })?.reply,
      ),
    })),
  );

  expect(answers).toEqual(
    PRESETS.flatMap((preset) =>
      KINDS.map((kind) => ({ preset, kind, allowed: decide(preset, kind) === "allow" })),
    ),
  );
});

test("a request with no allow form is declined with an error under every preset", () => {
  const answered = PRESETS.map((preset) =>
    answerFor(preset)({ id: 9, method: "item/tool/call", params: {} }),
  );

  expect(answered.map((each) => each?.reply)).toEqual(
    PRESETS.map(() => ({ id: 9, error: expect.objectContaining({ code: -32601 }) })),
  );
  expect(answered.map((each) => each?.notice)).toEqual(
    PRESETS.map((preset) => approvalNotice(preset, "other", "decline", true)),
  );
  expect(answerFor("full-access")({ method: "turn/started", params: {} })).toBeUndefined();
});

test("the account answer names how codex signs in, and never more", () => {
  expect(accountOf({ account: { type: "chatgpt", email: "a@b.c", planType: "pro" } })).toEqual({
    signed_in: true,
    kind: "chatgpt",
    detail: "plan pro",
  });
  expect(accountOf({ account: null, requiresOpenaiAuth: true }).signed_in).toBe(false);
  expect(accountOf({ account: null, requiresOpenaiAuth: false })).toMatchObject({
    signed_in: true,
    kind: "provider",
  });
});

test("the older approval requests and an MCP elicitation get the shapes their schemas ask for", () => {
  const reply = (preset: "full-access" | "read-only", method: string) =>
    answerFor(preset)({ id: "r", method, params: {} })?.reply;

  expect(reply("full-access", "execCommandApproval")).toEqual({
    id: "r",
    result: { decision: "approved" },
  });
  expect(reply("read-only", "execCommandApproval")).toEqual({
    id: "r",
    result: { decision: "denied" },
  });
  expect(reply("full-access", "applyPatchApproval")).toEqual({
    id: "r",
    result: { decision: "approved" },
  });
  expect(reply("full-access", "mcpServer/elicitation/request")).toEqual({
    id: "r",
    result: { action: "decline", content: null, _meta: null },
  });
});

test("a method named like an object property is still a request with no allow form", () => {
  const answered = answerFor("full-access")({ id: 3, method: "toString", params: {} });

  expect(answered?.reply).toEqual({ id: 3, error: expect.objectContaining({ code: -32601 }) });
  expect(answered?.notice).toBe(approvalNotice("full-access", "other", "decline", true));
});

test("a permission request is granted exactly what it asked for, for the turn, or nothing", () => {
  const asked = { network: { enabled: true }, fileSystem: null };
  const reply = (preset: "full-access" | "read-only") =>
    answerFor(preset)({
      id: 5,
      method: "item/permissions/requestApproval",
      params: { permissions: asked },
    })?.reply;

  expect(reply("full-access")).toEqual({
    id: 5,
    result: { permissions: { network: { enabled: true } }, scope: "turn" },
  });
  expect(reply("read-only")).toEqual({ id: 5, result: { permissions: {}, scope: "turn" } });
});

test("command and file-change approvals answer the exact decision literals codex reads", () => {
  const reply = (preset: "full-access" | "read-only", method: string) =>
    answerFor(preset)({ id: 2, method, params: {} })?.reply;

  for (const method of [
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
  ]) {
    expect(reply("full-access", method)).toEqual({ id: 2, result: { decision: "accept" } });
    expect(reply("read-only", method)).toEqual({ id: 2, result: { decision: "decline" } });
  }
});
