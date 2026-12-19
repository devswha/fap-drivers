import { expect, test } from "bun:test";
import type { AcpConnection, ErrorCode, Json, Result } from "../sdk.ts";
import { ask, declineOf, type Asking, type Request } from "../src/faces/acp/asks.ts";

// What the face does with a request when no harness can stand behind the answer: the calls it
// makes to the host, with a host and an editor that answer as each case needs.

type Call = { readonly op: string; readonly params: Json };

const refused = (code: ErrorCode): Result<object> => ({
  kind: "error",
  error: { code, message: code },
});

const rig = (editorReply: Json | Error, host: (call: Call) => Result<object>) => {
  const calls: Call[] = [];
  const asked: string[] = [];
  const connection: AcpConnection = {
    request: (method) => {
      asked.push(method);
      return editorReply instanceof Error
        ? Promise.reject(editorReply)
        : Promise.resolve(editorReply);
    },
    notify: () => {},
    closed: Promise.resolve(),
  };
  const asking: Asking = {
    connection,
    client: {
      call: (op, params) => {
        calls.push({ op, params });
        return Promise.resolve(host({ op, params }));
      },
      events: () => {
        throw new Error("no events here");
      },
    },
    version: "v1",
    editor: {},
    warn: () => {},
  };
  return { asking, calls, asked };
};

const PERMISSION: Request = {
  request_id: "r1",
  turn_id: "t0001",
  request_kind: "permission",
  title: "edit a.ts",
  options: [
    { option_id: "yes", name: "Allow", option_kind: "allow_once" },
    { option_id: "never", name: "Never", option_kind: "reject_always" },
    { option_id: "no", name: "Decline", option_kind: "reject_once" },
  ],
};

const answered = (calls: readonly Call[]) => calls.map((call) => [call.op, call.params]);

test("a decline is the reject_once option, then any reject option, and an elicitation's is decline", () => {
  expect(declineOf(PERMISSION)).toEqual({ option_id: "no" });
  const always = PERMISSION.options?.filter((option) => option["option_id"] !== "no") ?? [];
  expect(declineOf({ ...PERMISSION, options: always })).toEqual({ option_id: "never" });
  expect(declineOf({ ...PERMISSION, options: [PERMISSION.options?.[0] ?? {}] })).toBeUndefined();
  expect(declineOf({ ...PERMISSION, request_kind: "elicitation" })).toEqual({
    answer: { action: "decline" },
  });
});

test("an answer the host refuses is followed by the decline", async () => {
  const { asking, calls } = rig({ outcome: { outcome: "selected", optionId: "yes" } }, (call) =>
    call.params["option_id"] === "yes" ? refused("scope_denied") : { kind: "ok" },
  );
  await ask(asking, "s", PERMISSION, new AbortController().signal);
  expect(answered(calls)).toEqual([
    ["request_answer", { thread: "s", request_id: "r1", option_id: "yes" }],
    ["request_answer", { thread: "s", request_id: "r1", option_id: "no" }],
  ]);
});

test("a request with no way to decline ends its turn when the editor does not answer", async () => {
  const { asking, calls } = rig(new Error("gone"), () => ({ kind: "ok" }));
  const allowOnly = { ...PERMISSION, options: [PERMISSION.options?.[0] ?? {}] };
  await ask(asking, "s", allowOnly, new AbortController().signal);
  expect(answered(calls)).toEqual([["thread_interrupt", { thread: "s", turn_id: "t0001" }]]);
});

test("an editor that declared no elicitation is not asked, and the elicitation is declined", async () => {
  const { asking, calls, asked } = rig({ action: "accept", content: {} }, () => ({ kind: "ok" }));
  const elicitation = { ...PERMISSION, request_kind: "elicitation", schema: { type: "object" } };
  await ask(asking, "s", elicitation, new AbortController().signal);
  expect(asked).toEqual([]);
  expect(answered(calls)).toEqual([
    ["request_answer", { thread: "s", request_id: "r1", answer: { action: "decline" } }],
  ]);
});

test("a request another caller answered first is left alone", async () => {
  const withdrawn = new AbortController();
  const { asking, calls } = rig({ outcome: { outcome: "cancelled" } }, () => ({ kind: "ok" }));
  withdrawn.abort();
  await ask(asking, "s", PERMISSION, withdrawn.signal);
  expect(calls).toEqual([]);
});
