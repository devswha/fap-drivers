import { expect, test } from "bun:test";
import { scopeRefusal } from "../src/core/requests/request-answer.ts";

// The ceiling check of request_answer fails closed: only a known reject option passes unchecked,
// any other option needs the host's preset ceiling to allow the request's kind, and a request
// that names no kind is held to `permission`.

const options = [
  { option_id: "always", name: "Always", option_kind: "allow_always" },
  { option_id: "bare", name: "Yes" },
  { option_id: "new", name: "Maybe", option_kind: "allow_for_session" },
  { option_id: "no", name: "No", option_kind: "reject_once" },
  { option_id: "never", name: "Never", option_kind: "reject_always" },
];

const code = (refusal: ReturnType<typeof scopeRefusal>) => refusal?.body.code;

test("a request that names no approval kind is held to permission", () => {
  expect(code(scopeRefusal("read-only", { options }, "always"))).toBe("scope_denied");
  expect(code(scopeRefusal("accept-edits", { options }, "always"))).toBe("scope_denied");
  expect(code(scopeRefusal("full-access", { options }, "always"))).toBeUndefined();
});

test("an option without a kind, or of a kind the host does not know, needs the ceiling", () => {
  const command = { approval_kind: "command" as const, options };
  expect(code(scopeRefusal("read-only", command, "bare"))).toBe("scope_denied");
  expect(code(scopeRefusal("read-only", command, "new"))).toBe("scope_denied");
  expect(code(scopeRefusal("full-access", command, "bare"))).toBeUndefined();
});

test("a reject option, an answer without an option, and a question's answer always pass", () => {
  const command = { approval_kind: "command" as const, options };
  expect(code(scopeRefusal("read-only", command, "no"))).toBeUndefined();
  expect(code(scopeRefusal("read-only", command, "never"))).toBeUndefined();
  expect(code(scopeRefusal("read-only", command, undefined))).toBeUndefined();
  const question = { approval_kind: "question" as const, options };
  expect(code(scopeRefusal("read-only", question, "always"))).toBeUndefined();
});

test("a file change is allowed under an accept-edits ceiling and a command is not", () => {
  const edit = { approval_kind: "file_change" as const, options };
  const command = { approval_kind: "command" as const, options };
  expect(code(scopeRefusal("accept-edits", edit, "always"))).toBeUndefined();
  expect(code(scopeRefusal("accept-edits", command, "always"))).toBe("scope_denied");
});
