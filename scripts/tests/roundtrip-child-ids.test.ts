import { expect, test } from "bun:test";
import { childIdProblem } from "../src/conformance/roundtrip-clauses.ts";

const child = (sessionId: string, title = "t") => ({
  sessionUpdate: "subagent_update",
  sessionId,
  title,
});
const said = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } };

test("each agent child id names one thread and each thread one child id, both ways", () => {
  const sent = [child("a"), said, child("a", "u"), child("b")];
  expect(childIdProblem([child("T1"), said, child("T1", "u"), child("T2")], sent)).toBeUndefined();
  expect(childIdProblem([child("T1"), said, child("T9", "u"), child("T2")], sent)).toBe(
    "child a named two threads: T1 and T9",
  );
  expect(childIdProblem([child("T1"), said, child("T1", "u"), child("T1")], sent)).toBe(
    "thread T1 named two children: a and b",
  );
  expect(childIdProblem([child(""), said], [child("a"), said])).toBe(
    "child a at 0 reached the client with no thread id",
  );
});
