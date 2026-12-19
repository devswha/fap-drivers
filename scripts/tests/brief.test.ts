import { expect, test } from "bun:test";
import { brief } from "../src/handover/brief.ts";

const tags = (text: string): string[] =>
  [...text.matchAll(/^<([a-z_]+)>$/gm)].map((match) => match[1] ?? "");

test("a brief without lane fields renders exactly as before", () => {
  const text = brief({ goal: "Add the page.", context: "A Bun app.", verify: ["bun test"] });

  expect(text).toBe(
    [
      "<context>",
      "A Bun app.",
      "</context>",
      "",
      "<verification>",
      "Run each command from the working directory. Every one must exit 0:",
      "- bun test",
      "</verification>",
      "",
      "<task>",
      "Add the page.",
      "</task>",
      "",
      "<rules>",
      "1. Before you finish, run everything under verification and fix what fails. Report each command with the exit code you observed. A check you did not run goes under unverified, never under passed.",
      "2. End with: the files you changed, each command with its exit code, screenshot paths, every deviation from the contract, and what you could not verify.",
      "</rules>",
    ].join("\n"),
  );
});

test("lane fields come first with the material, and the task and rules stay last", () => {
  const text = brief({
    goal: "Add the page.",
    context: "A Bun app.",
    done: ["The page loads."],
    task: "repo#12",
    attempt: 2,
    waits_for: ["the schema PR"],
    reuse: ["node_modules is installed"],
    report: { to: "the parent thread", result_file: "/tmp/result.md" },
  });

  expect(tags(text)).toEqual([
    "lane",
    "waits_for",
    "reuse",
    "context",
    "acceptance",
    "result",
    "task",
    "rules",
  ]);
  expect(text).toContain("<lane>\nTask: repo#12\nAttempt: 2\n</lane>");
  expect(text).toContain(
    "<waits_for>\nWait for these before the work that depends on them:\n- the schema PR\n</waits_for>",
  );
  expect(text).toContain(
    "<reuse>\nReuse these instead of redoing them:\n- node_modules is installed\n</reuse>",
  );
  expect(text).toContain(
    "<result>\nReport to: the parent thread\nWrite the same final report into /tmp/result.md.\n</result>",
  );
});

test("a lane field left out or empty renders nothing", () => {
  const text = brief({ goal: "g", attempt: 1, waits_for: [], report: { to: "the lead" } });

  expect(tags(text)).toEqual(["lane", "result", "task", "rules"]);
  expect(text).toContain("<lane>\nAttempt: 1\n</lane>");
  expect(text).toContain("<result>\nReport to: the lead\n</result>");
});
