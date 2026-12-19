import { expect, test } from "bun:test";
import { answerBetween, readAnswer } from "../src/bridges/screen.ts";
import { withSchema } from "../src/core/content/structured.ts";

// The shape agy's terminal UI showed on a real machine: a rule above each echo, the echo in
// herdr-core's <hc from> tag when a terminal sent it, the answer under it, then the agent's
// rule, input box and status line.
const RULE = "─".repeat(60);
const BANNER = ["     ▀▀▀▀▀▀       Antigravity CLI 1.5.15", RULE];
const BOTTOM = [
  RULE,
  ">",
  RULE,
  "? for shortcuts                       auto · Gemini 4 Neon · high",
];
const EARLIER = [`> <hc from="host/t1">Reply with exactly: ping</hc>`, "  ping"];

const screens = (echo: readonly string[], answer: readonly string[]) => ({
  before: [...BANNER, ...EARLIER, ...BOTTOM].join("\n"),
  after: [...BANNER, ...EARLIER, RULE, ...echo, ...answer, ...BOTTOM].join("\n"),
});

test("the answer is what the turn added after the echo, without the agent's input box", () => {
  const { before, after } = screens(
    [`> <hc from="host/t1">Reply with exactly: pong</hc>`],
    ["  pong"],
  );

  expect(answerBetween(before, after, "Reply with exactly: pong")).toBe("pong");
});

test("an untagged echo that wraps is ended by the end of the message", () => {
  const message = `${"context line that is long ".repeat(12)}\n\nReply with exactly: pong`;
  const echo = [
    `> ${"context line that is long ".repeat(6)}`,
    `  ${"context line that is long ".repeat(6)}`,
    "  Reply with exactly: pong",
  ];
  const { before, after } = screens(echo, ["  pong", "  and a second line"]);

  expect(answerBetween(before, after, message)).toBe("pong\nand a second line");
});

test("a folded thinking summary above the answer is not part of it", () => {
  const { before, after } = screens(
    [`> <hc from="host/t1">Reply with exactly: pong</hc>`],
    ["  ▸ Thought for 2s, 116 tokens", "  pong"],
  );

  expect(answerBetween(before, after, "Reply with exactly: pong")).toBe("pong");
});

test("a message that ends with a JSON schema keeps the JSON answer whole", () => {
  const schema = { type: "object", properties: { block: { type: "number" } } };
  const { message } = withSchema({ message: "Report the block." }, schema);
  const echo = message.split("\n").map((line, at) => (at === 0 ? `> ${line}` : `  ${line}`));
  const answer = ["  ```json", "  {", '    "block": 2', "  }", "  ```"];
  const { before, after } = screens(echo, answer);

  expect(answerBetween(before, after, message)).toBe('```json\n{\n  "block": 2\n}\n```');
});

test("a history window that scrolled between the two reads still finds where the turn began", () => {
  const { before, after } = screens([`> <hc from="host/t1">go</hc>`], ["  done"]);
  const scrolled = after.split("\n").slice(1).join("\n");

  expect(answerBetween(before, scrolled, "go")).toBe("done");
});

test("the same message answered the same way again is still this turn's answer", () => {
  const turn = [RULE, `> <hc from="host/t1">Reply with exactly: pong</hc>`, "  pong"];
  const before = [...BANNER, ...EARLIER, ...turn, ...turn, ...BOTTOM].join("\n");
  const after = [...BANNER, ...EARLIER, ...turn, ...turn, ...turn, ...BOTTOM].join("\n");

  expect(answerBetween(before, after, "Reply with exactly: pong")).toBe("pong");
});

test("with a full history window the third identical turn is still found", () => {
  const turn = [RULE, `> <hc from="host/t1">continue</hc>`, "  done."];
  const full = (turns: number) => [
    ...Array.from({ length: 40 }, (_, at) => `  line ${at}`),
    ...Array.from({ length: turns }, () => turn).flat(),
  ];
  const window = (lines: readonly string[]) => [...lines.slice(-30), ...BOTTOM].join("\n");

  expect(answerBetween(window(full(2)), window(full(3)), "continue")).toBe("done.");
});

test("an answer longer than the history window comes back whole from a wider read", async () => {
  const history = (turns: readonly (readonly string[])[]) => [
    ...BANNER,
    ...Array.from({ length: 600 }, (_, at) => `  earlier ${at}`),
    ...turns.flat(),
  ];
  const answer = Array.from({ length: 1000 }, (_, at) => `  answer ${at}`);
  const screen = [...history([]), ...BOTTOM];
  const done = [...history([[RULE, `> <hc from="host/t1">go</hc>`], answer]), ...BOTTOM];
  const reads: number[] = [];
  const read = (lines: number) => {
    reads.push(lines);
    return Promise.resolve(done.slice(-lines).join("\n"));
  };

  const got = await readAnswer(screen.slice(-400).join("\n"), "go", read, 400);

  expect(got.split("\n")).toEqual(answer.map((line) => line.trim()));
  expect(reads).toEqual([400, 800, 1600]);
});

test("a 550-line answer whose top read line matches a single prior tail line still anchors whole after widening", async () => {
  const beforeLines = [
    ...BANNER,
    ...EARLIER,
    ...Array.from({ length: 30 }, (_, i) => `  ctx ${i}`),
    "  done.",
    ...BOTTOM,
  ];
  const matchAt400 = 550 - (400 - BOTTOM.length);
  const answer = Array.from({ length: 550 }, (_, i) =>
    i === matchAt400 ? "  done." : `  part ${i}`,
  );
  const done = [
    ...beforeLines.slice(0, -BOTTOM.length),
    RULE,
    '> <hc from="host/t1">go</hc>',
    ...answer,
    ...BOTTOM,
  ];
  const reads: number[] = [];
  const read = (lines: number) => {
    reads.push(lines);
    return Promise.resolve(done.slice(-lines).join("\n"));
  };

  const got = await readAnswer(beforeLines.slice(-400).join("\n"), "go", read, 400);

  expect(got.split("\n")).toEqual(answer.map((line) => line.trim()));
  expect(reads).toEqual([400, 800]);
});

test("a 1300-line long answer comes back whole across wider reads", async () => {
  const history = [...BANNER, ...Array.from({ length: 600 }, (_, i) => `  earlier ${i}`)];
  const answer = Array.from({ length: 1300 }, (_, i) => `  line ${i}`);
  const screen = [...history, ...BOTTOM];
  const done = [...history, RULE, '> <hc from="host/t1">go</hc>', ...answer, ...BOTTOM];
  const reads: number[] = [];
  const read = (lines: number) => {
    reads.push(lines);
    return Promise.resolve(done.slice(-lines).join("\n"));
  };

  const got = await readAnswer(screen.slice(-400).join("\n"), "go", read, 400);

  expect(got.split("\n")).toEqual(answer.map((line) => line.trim()));
  expect(reads).toEqual([400, 800, 1600]);
});

test("when terminal scrollback is capped and widening adds no lines, readAnswer stops immediately", async () => {
  const history = [...BANNER, ...Array.from({ length: 800 }, (_, i) => `  earlier ${i}`)];
  const answer = Array.from({ length: 700 }, (_, i) => `  answer ${i}`);
  const screen = [...history, ...BOTTOM];
  const done = [...history, RULE, '> <hc from="host/t1">go</hc>', ...answer, ...BOTTOM];
  const reads: number[] = [];
  const cap = 600;
  const read = (lines: number) => {
    reads.push(lines);
    return Promise.resolve(done.slice(-Math.min(lines, cap)).join("\n"));
  };

  const got = await readAnswer(screen.slice(-400).join("\n"), "go", read, 400);

  expect(reads).toEqual([400, 800, 1600]);
  expect(got.split("\n")).toHaveLength(596);
});
