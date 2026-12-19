import { expect, test } from "bun:test";
import { acp, isRecord, type Json } from "../sdk.ts";
import { META_MAX, shownRequest, URL_MAX } from "../src/faces/acp/shown.ts";
import { definitions, instanceOf, loadSchema, variants } from "../src/conformance/acp-schema.ts";
import { escapedText, REQUEST_TEXT_MAX, TRUNCATED } from "../src/wire/acp/request-text.ts";

// What the face puts to an editor is shown to a person, so every string in it passes one rule on
// its way out: an id or a url must already have its shape, and any other string is stripped of
// what a terminal or an editor would act on and cut at the limit. `_meta` stays structured, under
// a size limit of its own.

const HOSTILE = "a\u001b]8;;x\u0007b\r\u202ec\u200bd\u2028e\u0000";
const CLEAN = "abcd\ne";
const LONG = "y".repeat(REQUEST_TEXT_MAX * 2);

const shown = (params: Json): Json => {
  const result = shownRequest(params);
  if ("refused" in result) throw new Error(`refused: ${result.refused}`);
  return result.params;
};

const refusal = (params: Json): string | undefined => {
  const result = shownRequest(params);
  return "refused" in result ? result.refused : undefined;
};

test("a permission request's subject, both versions: what it shows is stripped, what runs is escaped", () => {
  const call = {
    toolCallId: "call-1",
    title: HOSTILE,
    kind: "execute",
    content: [{ type: "content", content: { type: "text", text: LONG } }],
    locations: [{ path: HOSTILE }],
    rawInput: { [HOSTILE]: HOSTILE, nested: [HOSTILE] },
  };
  const v1 = shown({ sessionId: "s", toolCall: call, options: [] });
  // An execute call's title is its command: escaped as what runs, not stripped.
  expect(v1["toolCall"]).toMatchObject({
    toolCallId: "call-1",
    title: escapedText(HOSTILE),
    locations: [{ path: escapedText(HOSTILE) }],
    rawInput: { [escapedText(HOSTILE)]: escapedText(HOSTILE), nested: [escapedText(HOSTILE)] },
  });
  const text = JSON.stringify(v1);
  expect(text.includes("y".repeat(REQUEST_TEXT_MAX))).toBe(false);
  expect(text.includes(TRUNCATED)).toBe(true);
  const v2 = shown({
    sessionId: "s",
    title: HOSTILE,
    description: HOSTILE,
    subject: { type: "command", command: HOSTILE, cwd: HOSTILE },
    options: [],
  });
  expect(v2).toMatchObject({
    title: CLEAN,
    description: CLEAN,
    subject: { type: "command", command: escapedText(HOSTILE), cwd: escapedText(HOSTILE) },
  });
});

test("an option's name and kind are stripped, and its id must already be a plain id", () => {
  const options = [{ optionId: "allow", name: HOSTILE, kind: "allow_once" }];
  expect(shown({ sessionId: "s", options })["options"]).toEqual([
    { optionId: "allow", name: CLEAN, kind: "allow_once" },
  ]);
  expect(
    refusal({ sessionId: "s", options: [{ optionId: "allow", name: "n", kind: HOSTILE }] }),
  ).toBe("options[0].kind");
  expect(refusal({ sessionId: "s", options: [{ optionId: "a\u001b[2Jb", name: "n" }] })).toBe(
    "options[0].optionId",
  );
  expect(refusal({ sessionId: "s", options: [{ optionId: "x".repeat(300), name: "n" }] })).toBe(
    "options[0].optionId",
  );
});

test("a form's title, labels, descriptions and choices are stripped; its ids must be plain", () => {
  const params = shown({
    sessionId: "s",
    message: HOSTILE,
    mode: "form",
    toolCallId: "call-1",
    requestedSchema: {
      type: "object",
      title: HOSTILE,
      properties: {
        name: { type: "string", title: HOSTILE, description: HOSTILE, enum: [HOSTILE] },
      },
    },
  });
  expect(params).toMatchObject({
    message: CLEAN,
    requestedSchema: {
      title: CLEAN,
      properties: { name: { title: CLEAN, description: CLEAN, enum: [CLEAN] } },
    },
  });
  expect(refusal({ sessionId: "s", mode: "form", toolCallId: "c\u202e1" })).toBe("toolCallId");
});

test("a url must be http or https with nothing a terminal acts on, and an elicitation id plain", () => {
  const base = { sessionId: "s", mode: "url", message: "m", elicitationId: "e-1" };
  expect(shown({ ...base, url: "https://example.com/sign-in?x=1" })["url"]).toBe(
    "https://example.com/sign-in?x=1",
  );
  for (const url of [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "https://a.example/\u001b[2J",
    "not a url",
  ])
    expect([url, refusal({ ...base, url })]).toEqual([url, "url"]);
  expect(refusal({ ...base, url: "https://a.example", elicitationId: "e\r1" })).toBe(
    "elicitationId",
  );
});

test("_meta stays structured with its strings stripped, and one over the limit is dropped", () => {
  const meta = { "example.com/k": { note: HOSTILE, depth: [1, { flag: true }] } };
  const params = shown({ sessionId: "s", title: "t", options: [], ["_meta"]: meta });
  expect(params["_meta"]).toEqual({ "example.com/k": { note: CLEAN, depth: [1, { flag: true }] } });
  const big = { blob: "z".repeat(META_MAX) };
  const result = shownRequest({
    sessionId: "s",
    title: "t",
    ["_meta"]: big,
    options: [{ optionId: "o", name: "n", ["_meta"]: big }],
  });
  if ("refused" in result) throw new Error("refused");
  expect(Object.hasOwn(result.params, "_meta")).toBe(false);
  expect(result.params["options"]).toEqual([{ optionId: "o", name: "n" }]);
  expect(result.dropped).toEqual(["_meta", "options[0]._meta"]);
});

test("a cut never splits a character, and ESC before an astral character takes it whole", () => {
  const params = shown({
    sessionId: "s",
    title: `${"x".repeat(REQUEST_TEXT_MAX - TRUNCATED.length - 1)}\u{1f600}${"t".repeat(REQUEST_TEXT_MAX)}`,
    description: "a\u001b\u{1f600}b",
    options: [],
  });
  const title = String(params["title"]);
  expect(title.endsWith(TRUNCATED)).toBe(true);
  expect(
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u.test(title),
  ).toBe(false);
  expect(params["description"]).toBe("ab");
});

test("a key is cleaned before it is read: no hidden character makes a key another, and two that clean to one refuse", () => {
  const big = { blob: "z".repeat(META_MAX) };
  expect(refusal({ sessionId: "s", title: "t", options: [], ["_me\u200bta"]: big })).toBe("_meta");
  expect(refusal({ sessionId: "s", title: "t", options: [], ["no\u202ete"]: "x" })).toBe("note");
  expect(
    refusal({ sessionId: "s", title: "t", options: [], ["toolCallId\u200b"]: "x".repeat(3000) }),
  ).toBe("toolCallId");
  expect(refusal({ sessionId: "s", title: "t", ["tit\u200ble"]: "u", options: [] })).toBe("title");
});

test("a url is at most URL_MAX characters, a string, http or https, and holds no credentials", () => {
  const base = { sessionId: "s", mode: "url", message: "m", elicitationId: "e-1" };
  expect(refusal({ ...base, url: `https://a.example/${"p".repeat(URL_MAX)}` })).toBe("url");
  expect(refusal({ ...base, url: "https://user:pw@a.example/" })).toBe("url");
  expect(refusal({ ...base, url: "https://user@a.example/" })).toBe("url");
  expect(refusal({ ...base, url: 7 })).toBe("url");
});

test("an id that is not a string is refused", () => {
  expect(refusal({ sessionId: "s", options: [{ optionId: 7, name: "n" }] })).toBe(
    "options[0].optionId",
  );
  expect(refusal({ sessionId: "s", mode: "form", message: "m", toolCallId: { a: 1 } })).toBe(
    "toolCallId",
  );
});

test("a diff's path and texts, and a location's path, are escaped like what runs", () => {
  const trojan = "if (ok) {\u202e } else {";
  const params = shown({
    sessionId: "s",
    toolCall: {
      toolCallId: "c",
      content: [{ type: "diff", path: "/a\u202eb", oldText: "x", newText: trojan }],
      locations: [{ path: "/a\u202eb" }],
    },
    options: [],
  });
  expect(params["toolCall"]).toMatchObject({
    content: [{ path: escapedText("/a\u202eb"), newText: escapedText(trojan) }],
    locations: [{ path: escapedText("/a\u202eb") }],
  });
});

test("a request nested past DEPTH_MAX, or over REQUEST_MAX as a whole, is refused, never thrown", () => {
  let deep: unknown = "x";
  for (let at = 0; at < 30_000; at += 1) deep = { d: deep };
  expect(
    "refused" in shownRequest({ sessionId: "s", title: "t", options: [], ["_meta"]: { k: deep } }),
  ).toBe(false);
  expect(refusal({ sessionId: "s", title: "t", options: [], extra: deep })).toBeDefined();
  const many = Array.from({ length: 200 }, (_, at) => ({
    optionId: `o${at}`,
    name: "n".repeat(4000),
  }));
  expect(refusal({ sessionId: "s", title: "t", options: many })).toBe("request");
});

test("a v2 diff's paths and patch text are escaped like what runs, never stripped or cut", () => {
  const patch = `+if (isAdmin\u202e \u2066// only admins\u2069 \u2066) {${"\n+x".repeat(1800)}`;
  const params = shown({
    sessionId: "s",
    title: "t",
    subject: {
      type: "tool_call",
      toolCall: {
        toolCallId: "c",
        content: [
          {
            type: "diff",
            changes: [{ path: "/w/a\u200b.js" }, { oldPath: "/w/o\u202e.js", path: "/w/n.js" }],
            patch: { format: "git", text: patch },
          },
        ],
        locations: [{ path: "/w/a\u200b.js" }],
      },
    },
    options: [],
  });
  expect(params["subject"]).toMatchObject({
    toolCall: {
      content: [
        {
          changes: [
            { path: escapedText("/w/a\u200b.js") },
            { oldPath: escapedText("/w/o\u202e.js"), path: "/w/n.js" },
          ],
          patch: { format: "git", text: escapedText(patch) },
        },
      ],
      locations: [{ path: escapedText("/w/a\u200b.js") }],
    },
  });
});

test("default-ignorable and other invisible characters are hidden, and a url with a backslash or spaces is refused", () => {
  for (const code of [0x17b4, 0x17b5, 0x2800, 0x1d159, 0x16fe4, 0xfffc])
    expect([code, escapedText(String.fromCodePoint(code)).startsWith("\\u")]).toEqual([code, true]);
  const base = { sessionId: "s", mode: "url", message: "m", elicitationId: "e-1" };
  expect(refusal({ ...base, url: "https://good.example\\@evil.example/" })).toBe("url");
  expect(refusal({ ...base, url: " https://a.example/" })).toBe("url");
});

// Every string a diff carries is written to disk or names what is written, on either version, so
// the approver must read it exactly: built from each pinned schema's own diff shape, with a
// hidden character and more than the text limit in every string, nothing may come out stripped
// or cut.
test("every string of a diff, built from each pinned schema, is escaped whole", async () => {
  const SAID = `x\u202e\u2066y${"z".repeat(REQUEST_TEXT_MAX)}`;
  const fill = (value: unknown): unknown => {
    if (typeof value === "string") return SAID;
    if (Array.isArray(value)) return value.map(fill);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [
        key,
        acp.DISCRIMINATORS.has(key) ? inner : fill(inner),
      ]),
    );
  };
  for (const version of ["v1", "v2"] as const) {
    const defs = definitions(await loadSchema(`schema/${version}/schema.unstable.json`));
    const diff = variants(defs, "ToolCallContent", "type").get("diff");
    const made = fill(instanceOf(defs, diff, "diff"));
    const params = shown({
      sessionId: "s",
      title: "t",
      toolCall: { toolCallId: "c", content: [made] },
      options: [],
    });
    const call = params["toolCall"];
    const content = isRecord(call) && Array.isArray(call["content"]) ? call["content"] : [];
    const [item] = content;
    const values = (value: unknown): string[] => {
      if (typeof value === "string") return [value];
      if (Array.isArray(value)) return value.flatMap(values);
      if (!isRecord(value)) return [];
      return Object.entries(value).flatMap(([key, inner]) =>
        acp.DISCRIMINATORS.has(key) ? [] : values(inner),
      );
    };
    const texts = values(item);
    expect([version, texts.length > 0]).toEqual([version, true]);
    for (const text of texts) expect([version, text]).toEqual([version, escapedText(SAID)]);
  }
});

test("a value the face decides by (a content item's type) must already be clean, on v1 and v2", () => {
  const trojan = "if (ok) {\u202e } else {";
  for (const type of ["diff\u200b", "\u001b[0mdiff", "di\u00adff", "diff\u{e0041}"])
    for (const toolCall of [
      { toolCallId: "c", content: [{ type, path: "/a", newText: trojan }] },
      {
        toolCallId: "c",
        content: [
          { type, changes: [{ path: "/a" }], patch: { format: "git_patch", text: trojan } },
        ],
      },
    ])
      expect([type, refusal({ sessionId: "s", title: "t", toolCall, options: [] })]).toEqual([
        type,
        "toolCall.content[0].type",
      ]);
});

test("a diff is escaped wherever it sits in a tool call, not only as a direct item of content", () => {
  const trojan = "if (ok) {\u202e } else {";
  const params = shown({
    sessionId: "s",
    title: "t",
    toolCall: {
      toolCallId: "c",
      content: { type: "diff", path: "/a", newText: trojan },
      extra: [{ type: "content", content: { type: "diff", path: "/b", newText: trojan } }],
    },
    options: [],
  });
  expect(params["toolCall"]).toMatchObject({
    content: { newText: escapedText(trojan) },
    extra: [{ content: { newText: escapedText(trojan) } }],
  });
});

test("a url needs // and a host before any path, with no @ and no space anywhere", () => {
  const base = { sessionId: "s", mode: "url", message: "m", elicitationId: "e-1" };
  for (const url of [
    "http:evil.example",
    "https://@evil.example/",
    "https://a.example/a b",
    "https://evil.example\\.good.example/",
  ])
    expect([url, refusal({ ...base, url })]).toEqual([url, "url"]);
});

test("a format character that is not default-ignorable is hidden too", () => {
  for (const code of [0x0600, 0xfff9])
    expect([code, escapedText(String.fromCodePoint(code)).startsWith("\\u")]).toEqual([code, true]);
});

// Every value a reader decides by, derived from the pinned schemas rather than listed here: a hidden
// character in any of them declines the request, wherever it sits.
test("a hidden character in any discriminator the schemas define declines the request", () => {
  expect(acp.DISCRIMINATORS.size).toBeGreaterThan(5);
  for (const name of acp.DISCRIMINATORS)
    for (const said of [`x\u200b`, `\u001b[0mx`, `x\u{e0041}`, `x\u0600`, ""])
      expect([
        name,
        said,
        refusal({ sessionId: "s", title: "t", options: [], extra: { [name]: said } }),
      ]).toEqual([name, said, `extra.${name}`]);
});

test("the discriminator rule does not reach into the agent's own data: raw input, raw output and _meta, v1 and v2", () => {
  for (const said of ["", "two\nlines", "x\ty", "x\u00a0y", "😀", "not-an-enum-value"]) {
    const own = {
      toolCallId: "c",
      rawInput: {
        query: "open bugs",
        type: said,
        state: said,
        status: said,
        filters: [{ type: said, nested: { kind: said } }],
      },
      rawOutput: { state: said, kind: said },
    };
    const meta = { ["_meta"]: { kind: said, type: said } };
    const v1 = { sessionId: "s", toolCall: own, options: [], ...meta };
    const v2 = {
      sessionId: "s",
      title: "t",
      subject: { type: "tool_call", toolCall: own },
      options: [],
      ...meta,
    };
    expect([said, refusal(v1), refusal(v2)]).toEqual([said, undefined, undefined]);
  }
});
