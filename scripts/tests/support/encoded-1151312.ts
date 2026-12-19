// The masking of encoded fields as sisyphuslabs/omo-harness-skill#222 merged it (1151312), frozen: the regression guard in
// acp-encoded-regression.test.ts holds every later version to mask at least what this one did.
import { isRecord } from "../../src/core/disk/files.ts";
import { parseJsonLine } from "../../src/core/disk/files.ts";
import { bytesRedactor } from "../../src/core/redaction/redact.ts";

// Fields of an agent's frames that ACP defines as base64 bytes, which no text masker reads: an
// image's or audio block's `data`, a resource's `blob`, and on v2 the `data` of the terminal
// output the agent sends itself. Each frame holding one is rewritten with those bytes masked
// before it is stored (raw.ndjson, a conversation's log) or folded into an event. A terminal's
// chunks share one redactor per terminal, so a value cut between two updates is still found;
// what that redactor holds back (bytes that could still begin a value) goes out with the
// terminal's next update. Any other field is text, masked as text.

type Redactor = ReturnType<typeof bytesRedactor>;

// A field's bytes are masked only when the field IS base64 in one alphabet: with its line breaks,
// spaces and padding removed, decoding and encoding it again gives back the same characters, so
// no character of it was skipped or remapped. That admits base64 wrapped at 76 columns, spaced in
// groups, or padded base64url, which a text pass could not read. Anything else, a value written in
// it as plain text included, is text: it is left as written for the text pass, which hides a value
// both as written and as base64 (redact.ts). A base64 field holding a value as text is text too, so
// neither pass can undo the other. A field rewritten is stored as plain base64 of its alphabet.
type Alphabet = "base64" | "base64url";
const bare = (data: string): string => data.replace(/[ \t\r\n]/g, "").replace(/=+$/, "");
// The alphabet its characters name: - or _ only base64url, + or / only base64; neither, then
// base64url when it is unpadded and not a whole number of quanta, else base64.
const alphabetOf = (data: string): Alphabet | undefined => {
  const chars = bare(data);
  if (chars === "" || (/[-_]/.test(chars) && /[+/]/.test(chars))) return undefined;
  const url =
    /[-_]/.test(chars) || (!/[+/]/.test(chars) && !data.includes("=") && chars.length % 4 !== 0);
  const alphabet: Alphabet = url ? "base64url" : "base64";
  return bare(Buffer.from(chars, alphabet).toString(alphabet)) === chars ? alphabet : undefined;
};

const masked = (
  hide: readonly string[],
  redactor: Redactor,
  data: string,
  last: boolean,
): string => {
  const alphabet = alphabetOf(data);
  if (alphabet === undefined || hide.some((value) => value !== "" && data.includes(value)))
    return data;
  return Buffer.concat([
    redactor.push(Buffer.from(bare(data), alphabet)),
    ...(last ? [redactor.end()] : []),
  ]).toString(alphabet);
};

// A content block of bytes: `{ type: "image" | "audio", data }` or a resource's `{ blob }`.
const blockField = (value: Readonly<Record<string, unknown>>): "data" | "blob" | undefined => {
  if ((value["type"] === "image" || value["type"] === "audio") && typeof value["data"] === "string")
    return "data";
  return typeof value["blob"] === "string" ? "blob" : undefined;
};

export const acpEncoded1151312 = (hide: readonly string[]): ((line: string) => string) => {
  if (!hide.some((value) => value !== "")) return (line) => line;
  const terminals = new Map<string, Redactor>();
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (!isRecord(value)) return value;
    const field = blockField(value);
    const out = Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, walk(inner)]));
    const bytes = field === undefined ? undefined : value[field];
    if (field === undefined || typeof bytes !== "string") return out;
    return { ...out, [field]: masked(hide, bytesRedactor(hide), bytes, true) };
  };
  // The fold stores a chunk without a string terminalId under the id "", so it shares that one.
  const terminal = (update: Readonly<Record<string, unknown>>) => {
    const given = update["terminalId"];
    const id = typeof given === "string" ? given : "";
    const data = update["data"];
    if (typeof data !== "string") return update;
    const redactor = terminals.get(id) ?? bytesRedactor(hide);
    terminals.set(id, redactor);
    return { ...update, data: masked(hide, redactor, data, false) };
  };
  return (line) => {
    const frame = parseJsonLine(line);
    if (frame === undefined) return line;
    const params = frame["params"];
    const update = isRecord(params) ? params["update"] : undefined;
    if (isRecord(params) && isRecord(update) && update["sessionUpdate"] === "terminal_output_chunk")
      return JSON.stringify({ ...frame, params: { ...params, update: terminal(update) } });
    const walked = JSON.stringify(walk(frame));
    return walked === JSON.stringify(frame) ? line : walked;
  };
};
