import { expect, test } from "bun:test";
import { RUN_MAX, shownRequest } from "../src/faces/acp/shown.ts";
import { escapedText, unescapedText } from "../src/wire/acp/request-text.ts";

// What will run (a command, its folder, a tool call's raw input) is shown escaped, so the person
// approving it reads exactly the bytes that run: every character that would act on a terminal or
// hide or reorder text is written as an escape, and a backslash as two.

const RAW = "rm -rf \\tmp\u001b[2J\r\n\t\u0000\u0085\u202e\u2066\u200b\ufeff\u2028\ud800x é 😀";

test("the escape form: \\xHH below U+0100, \\uHHHH above, a backslash doubled, all else as it is", () => {
  expect(escapedText("a\u001bb")).toBe("a\\x1bb");
  expect(escapedText("a\\b")).toBe("a\\\\b");
  expect(escapedText("\r\n\t\u0000\u007f\u0085")).toBe("\\x0d\\x0a\\x09\\x00\\x7f\\x85");
  expect(escapedText("\u202e\u2066\u200b\ufeff\u2028")).toBe("\\u202e\\u2066\\u200b\\ufeff\\u2028");
  expect(escapedText("\ud800x")).toBe("\\ud800x");
  expect(escapedText("é 😀 ok")).toBe("é 😀 ok");
});

test("an escaped command comes back to the same characters, and holds no raw control or hidden one", () => {
  const escaped = escapedText(RAW);
  expect(unescapedText(escaped)).toBe(RAW);
  for (let at = 0; at < escaped.length; at += 1) {
    const code = escaped.charCodeAt(at);
    const bad =
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x2069) ||
      code === 0xfeff ||
      code === 0x2028 ||
      code === 0x2029;
    expect([at, bad]).toEqual([at, false]);
  }
});

test("what runs is never shown cut: one whose escaped form is over the limit is declined", () => {
  const long = shownRequest({
    sessionId: "s",
    subject: { type: "command", command: "\u001b".repeat(RUN_MAX), cwd: "/w" },
    options: [],
  });
  expect(long).toEqual({
    refused: "subject.command",
    reason: expect.stringContaining("RUN_MAX"),
  });
  const padded = shownRequest({
    sessionId: "s",
    toolCall: { toolCallId: "c", rawInput: { command: `ls${" ".repeat(RUN_MAX)}; rm -rf /` } },
    options: [],
  });
  expect(padded).toEqual({
    refused: "toolCall.rawInput.command",
    reason: expect.stringContaining("RUN_MAX"),
  });
});

test("tag characters, other spaces, the soft hyphen and other hidden characters are escaped by property", () => {
  const said =
    "ls\u{e0041}\u{e0020}\u00a0\u00ad\u061c\u206a\u034f\ufe0f\u{e0100}\u3164\u180e\u2007";
  expect(escapedText(said)).toBe(
    "ls\\u{e0041}\\u{e0020}\\xa0\\xad\\u061c\\u206a\\u034f\\ufe0f\\u{e0100}\\u3164\\u180e\\u2007",
  );
  expect(unescapedText(escapedText(said))).toBe(said);
});

test("a command, its folder and raw input go to the editor escaped; a title is stripped", () => {
  const said = "a\u001b[2Jb\u202ec";
  const result = shownRequest({
    sessionId: "s",
    title: said,
    subject: { type: "command", command: said, cwd: said },
    toolCall: { toolCallId: "c", title: said, rawInput: { [said]: [said, { cmd: said }] } },
    options: [],
  });
  if ("refused" in result) throw new Error("refused");
  const escaped = escapedText(said);
  expect(result.params).toMatchObject({
    title: "abc",
    subject: { command: escaped, cwd: escaped },
    toolCall: { title: "abc", rawInput: { [escaped]: [escaped, { cmd: escaped }] } },
  });
});
