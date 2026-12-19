import { expect, test } from "bun:test";
import type { Json } from "../src/core/disk/files.ts";
import type { RequestAsk, Resolved } from "../src/core/requests/requests.ts";
import { askElicitation } from "../src/wire/acp/elicitation.ts";
import { askPermission } from "../src/wire/acp/permission.ts";
import { REQUEST_META_MAX, REQUEST_TEXT_MAX, TRUNCATED } from "../src/wire/acp/request-text.ts";
import { THREAD } from "./support/acp-engine.ts";

// What an agent writes in a request reaches the editor and the thread's log as display text: the
// wire bounds each text field and strips what a terminal or an editor would act on, and leaves
// `_meta` structured.

const raised = async (
  ask: (
    io: Parameters<typeof askPermission>[0],
    params: Json,
    withdrawn: Promise<Resolved>,
  ) => Promise<Json>,
  params: Json,
): Promise<RequestAsk> => {
  const asked: RequestAsk[] = [];
  await ask(
    {
      thread: THREAD,
      raise: (request) => {
        asked.push(request);
        return Promise.resolve({ outcome: "auto" });
      },
      tell: () => undefined,
    },
    params,
    new Promise(() => undefined),
  );
  const [request] = asked;
  if (request === undefined) throw new Error("nothing was raised");
  return request;
};

const V2_PERMISSION = {
  sessionId: "s",
  subject: { type: "tool_call", toolCall: { toolCallId: "c", title: "Edit", kind: "edit" } },
  options: [{ optionId: "r", name: "Reject", kind: "reject_once" }],
};

test("a request's title and description are cut at the limit, with a marker that says so", async () => {
  const long = "x".repeat(REQUEST_TEXT_MAX * 4);
  const request = await raised(askPermission, { ...V2_PERMISSION, title: long, description: long });
  for (const text of [request.title, request.description ?? ""]) {
    expect(text.length).toBe(REQUEST_TEXT_MAX);
    expect(text.endsWith(TRUNCATED)).toBe(true);
  }
  const question = await raised(askElicitation, { sessionId: "s", message: long, mode: "form" });
  expect(question.title.length).toBe(REQUEST_TEXT_MAX);
});

test("control characters and escape sequences are stripped, newlines and tabs kept", async () => {
  const said =
    "a\u001b[2J\u001b[31mred\u001b[0m\u001b]8;;https://x.example\u0007link\u001b]8;;\u001b\\\nb\tc\u0000\u0007\u009b31m\u0085d\u007f";
  const request = await raised(askPermission, { ...V2_PERMISSION, title: said, description: said });
  expect(request.title).toBe("aredlink\nb\tcd");
  expect(request.description).toBe("aredlink\nb\tcd");
  const question = await raised(askElicitation, { sessionId: "s", message: said, mode: "form" });
  expect(question.title).toBe("aredlink\nb\tcd");
});

test("_meta goes on as the structured value the agent sent, never as text", async () => {
  const meta = { "example.com/key": { note: "\u001b[2J", depth: [1, { a: true }] } };
  const request = await raised(askPermission, { ...V2_PERMISSION, title: "t", ["_meta"]: meta });
  expect(request).toMatchObject({ ["_meta"]: meta });
  const question = await raised(askElicitation, {
    sessionId: "s",
    message: "m",
    mode: "form",
    ["_meta"]: meta,
  });
  expect(question).toMatchObject({ ["_meta"]: meta });
});

test("a v1 permission request carries no description, since v1 defines none", async () => {
  const request = await raised(askPermission, {
    sessionId: "s",
    toolCall: { toolCallId: "c", title: "Edit", kind: "edit" },
    description: "v1 has no such field",
    options: [{ optionId: "r", name: "Reject", kind: "reject_once" }],
  });
  expect(request.title).toBe("Edit");
  expect(Object.hasOwn(request, "description")).toBe(false);
});

test("an option's name and a v1 tool call's title are stripped, carriage return included", async () => {
  const said = "a\r\u001b[2Kb\u202ec";
  const v1 = await raised(askPermission, {
    sessionId: "s",
    toolCall: { toolCallId: "c", title: said, kind: "edit" },
    options: [{ optionId: "r", name: said, kind: "reject_once" }],
  });
  expect(v1.title).toBe("abc");
  expect(v1.options).toEqual([expect.objectContaining({ name: "abc" })]);
  const v2 = await raised(askPermission, {
    ...V2_PERMISSION,
    title: said,
    options: [{ optionId: "r", name: said, kind: "reject_once" }],
  });
  expect(v2.options).toEqual([expect.objectContaining({ name: "abc" })]);
});

test("the wire keeps a request's _meta only when its JSON fits, so the log holds no oversized one", async () => {
  const big = { blob: "z".repeat(REQUEST_META_MAX) };
  const request = await raised(askPermission, { ...V2_PERMISSION, title: "t", ["_meta"]: big });
  expect(Object.hasOwn(request, "_meta")).toBe(false);
  const question = await raised(askElicitation, {
    sessionId: "s",
    message: "m",
    mode: "form",
    ["_meta"]: big,
  });
  expect(Object.hasOwn(question, "_meta")).toBe(false);
});

test("an option's own _meta is kept only when its JSON fits", async () => {
  const big = { blob: "z".repeat(REQUEST_META_MAX) };
  const request = await raised(askPermission, {
    ...V2_PERMISSION,
    title: "t",
    options: [{ optionId: "r", name: "Reject", kind: "reject_once", ["_meta"]: big }],
  });
  expect(request.options).toEqual([expect.not.objectContaining({ ["_meta"]: big })]);
});
