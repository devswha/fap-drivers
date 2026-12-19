import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { op_list } from "../../sdk.ts";
import { knownNames, NAMES, unknownNames } from "../../tools/check-names.ts";

// verify runs this, so a name outside references/names.md fails verify.
test("every op and field name is in references/names.md", () => {
  expect(unknownNames(knownNames(readFileSync(NAMES, "utf8")), op_list())).toEqual([]);
});

test("a planted op or field name that the file does not give is reported", () => {
  const known = knownNames("## Names in use\n`thread_send` and `thread`");
  const planted = [
    { name: "thread_send", input: { properties: { thread: {}, conversation_id: {} } } },
    { name: "session_open", input: { properties: {} } },
  ];
  expect(unknownNames(known, planted)).toEqual([
    "field thread_send.conversation_id",
    "op session_open",
  ]);
});

test("a name only another system's column gives, or a nested field, is reported (QA-HARNESS-7)", () => {
  const known = knownNames(
    "| Concept | FAP / fap-drivers | dori-link / dori.bot | local Dori SDK |\n| retry key | `idempotency_key` | `client_id` | `key` |\n## Names in use\n`thread_send` `thread` `opts`",
  );
  const planted = [
    {
      name: "thread_send",
      input: {
        properties: {
          thread: {},
          client_id: {},
          key: {},
          opts: { properties: { conversation_id: {} } },
        },
      },
    },
  ];
  expect(unknownNames(known, planted)).toEqual([
    "field thread_send.client_id",
    "field thread_send.key",
    "field thread_send.opts.conversation_id",
  ]);
});
