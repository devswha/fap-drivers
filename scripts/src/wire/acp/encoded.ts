import { isRecord } from "../../core/disk/files.ts";
import { parseJsonLine } from "../../core/disk/files.ts";
import {
  bytesRedactor,
  completes,
  HIDDEN,
  maskText,
  type Rest,
  VALUE_START,
} from "../../core/redaction/redact.ts";
import type { EncodedFrames } from "../../driver-kit/contract.ts";

// Fields of an agent's frames that ACP defines as base64 bytes, which no text masker reads: an
// image's or audio block's `data`, a resource's `blob`, and on v2 the `data` of the terminal
// output the agent sends itself, chunk by chunk or as a terminal_update's `output` snapshot. Each frame holding one is rewritten with those bytes masked
// before it is stored (raw.ndjson, a conversation's log) or folded into an event. A terminal's
// chunks share one redactor per terminal, so a value cut between two updates is still found;
// what that redactor holds back (bytes that could still begin a value) goes out with the
// terminal's next update, or, when the terminal exits, the driver ends the turn, the next turn's
// prompt is sent or the output ends first, as a chunk of its own the host adds for that terminal. In that chunk the bytes
// that begin a handed value are written as the mark, never in clear (a coincidental start of
// ordinary output is marked too, a cost accepted so no part of a value is ever shown); bytes that
// begin no value go out as written. Bytes flushed that way stay the start of the terminal's stream:
// a later chunk that completes a value with them has the rest of that value masked too, under the
// mark the flush wrote, so one value is one mark. Any other field is text, masked as text.

type Redactor = ReturnType<typeof bytesRedactor>;

// A field's bytes are masked only when the field IS base64 in one alphabet: with its line breaks,
// spaces and padding removed, decoding and encoding it again gives back the same characters, so
// no character of it was skipped or remapped. That admits base64 wrapped at 76 columns, spaced in
// groups, or padded base64url, which a text pass could not read. Anything else, a value written in
// it as plain text included, is text: it is left as written for the text pass, which hides a value
// both as written and as base64 (redact.ts). A base64 field holding a value as text is text too, so
// neither pass can undo the other. A field rewritten is stored as plain base64 of its alphabet.
type Alphabet = "base64" | "base64url";
// Any white space a writer may break or pad base64 or text with: Unicode white space, NEL and the
// zero-width characters.
const SPACE = /[\s\u0085\u200b-\u200d\u2060]/gu;
const bare = (data: string): string => data.replace(SPACE, "").replace(/=+$/, "");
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

type Bytes = (bytes: Buffer) => Buffer;

const masked = (hide: readonly string[], feed: Bytes, data: string): string => {
  // A value written as text with white space inside it is still that value: the field is stored
  // joined with the value hidden, as the text pass would hide it unbroken.
  const joined = data.replace(SPACE, "");
  if (hide.some((value) => value !== "" && !data.includes(value) && joined.includes(value)))
    return maskText(hide, joined);
  const alphabet = alphabetOf(data);
  if (alphabet === undefined || hide.some((value) => value !== "" && data.includes(value)))
    return data;
  const bytes = Buffer.from(bare(data), alphabet);
  const out = feed(bytes);
  // Bytes masking left as they were keep the field as it was written, so text that only happens
  // to be base64 characters ("test data") is never re-spelled.
  return out.equals(bytes) ? data : out.toString(alphabet);
};

// A content block of bytes: `{ type: "image" | "audio", data }` or a resource's `{ blob }`.
const blockField = (value: Readonly<Record<string, unknown>>): "data" | "blob" | undefined => {
  if ((value["type"] === "image" || value["type"] === "audio") && typeof value["data"] === "string")
    return "data";
  return typeof value["blob"] === "string" ? "blob" : undefined;
};

// One terminal's output stream. `flush` hands out what the redactor holds; a new redactor then
// reads those bytes again before the next chunk, and what it gives back for them (`owed`, already
// stored) is not given twice. When the next chunk completes a value with them, the masked output
// differs from `owed` where the value starts: the rest goes out masked, the flushed start stays.
// After a flush wrote the mark for a value's start, the stream remembers only the length and sha256
// of each rest that would complete it (redact.ts), until the next chunk, the next flush or the
// terminal's close. A next chunk that begins with one is masked whole by the new redactor, whose
// mark for it is the one the flush wrote already: that mark is what is owed.
const MARK = Buffer.from(HIDDEN, "latin1");
export const terminalStream = (hide: readonly string[]) => {
  let redactor: Redactor = bytesRedactor(hide);
  let owed: Buffer = Buffer.alloc(0);
  let rests: readonly Rest[] = [];
  const settle = (out: Buffer): Buffer => {
    let same = 0;
    while (same < out.length && same < owed.length && out[same] === owed[same]) same += 1;
    owed = same === out.length ? owed.subarray(same) : Buffer.alloc(0);
    return out.subarray(same);
  };
  return {
    push: (bytes: Buffer): Buffer => {
      if (completes(rests, bytes)) owed = MARK;
      rests = [];
      return settle(redactor.push(bytes));
    },
    /** `closing`: the terminal writes nothing more, so no rest is remembered. */
    flush: (closing: boolean): Buffer => {
      // Decided on the held bytes as they came, never on the masker's end: an inner value already
      // masked there would hide where an outer value that holds it begins.
      const raw = redactor.held();
      const fresh = raw.length > 0 && !raw.equals(owed);
      rests = fresh && !closing ? redactor.rests() : [];
      const stored = fresh ? redactor.close() : Buffer.alloc(0);
      if (!fresh) redactor.end();
      redactor = bytesRedactor(hide);
      // Re-read raw, these bytes stay the stream's start: a later chunk that completes a value with
      // them is masked whole, and what the new masker gives back for them alone is stored already.
      owed = raw;
      settle(redactor.push(raw));
      return stored;
    },
    /** What the stream remembers of a value a flush marked the start of. */
    remembered: (): readonly Rest[] => rests,
  };
};
type Held = { readonly stream: ReturnType<typeof terminalStream>; sessionId: unknown };

// A frame after which a terminal writes nothing more: its own exit (`terminal_update` with an exit
// status), or v1's prompt reply, which carries the turn's `stopReason` and ends every terminal
// (null). No v2 reply carries one (a v2 PromptResponse is `{ messageId }`) and an idle state may
// come mid-turn, so a v2 turn's end is taken from the next turn's prompt (`turn`) instead. A reply
// without a string `stopReason`, an idle state or another terminal's exit ends nothing.
const ending = (frame: Readonly<Record<string, unknown>>): string | null | undefined => {
  const result = frame["result"];
  if (isRecord(result) && typeof result["stopReason"] === "string") return null;
  const params = frame["params"];
  const update = isRecord(params) ? params["update"] : undefined;
  if (!isRecord(update)) return undefined;
  if (update["sessionUpdate"] !== "terminal_update" || !isRecord(update["exitStatus"]))
    return undefined;
  return typeof update["terminalId"] === "string" ? update["terminalId"] : "";
};

export const acpEncoded: EncodedFrames = (hide) => {
  if (!hide.some((value) => value !== ""))
    return { line: (line) => line, turn: () => undefined, flush: () => "", end: () => "" };
  const terminals = new Map<string, Held>();
  // What each ended terminal's redactor still held, as chunks of their own, before the frame.
  // `closing`: the terminal's own exit, or the end of the child's output.
  const flushed = (which: string | null, closing: boolean): string[] =>
    [...terminals.entries()]
      .filter(([id]) => which === null || id === which)
      .flatMap(([id, held]) => {
        const rest = held.stream.flush(closing);
        if (rest.length === 0) return [];
        const update = {
          sessionUpdate: "terminal_output_chunk",
          terminalId: id,
          data: rest.toString("base64"),
        };
        return [
          JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: held.sessionId, update },
          }),
        ];
      });
  // A field masked on its own. Its end follows the text rule, as a v1 terminal's end of stream:
  // held bytes that match VALUE_START characters of a value's start are the mark, a shorter match
  // is written as it came. Held bytes begin a value, and a value's UTF-8 is valid, so they always
  // lie in the text after the field's last invalid UTF-8 sequence: text after a binary header, a
  // Latin-1 file or a stray byte is held the same. An image or audio block is binary: its end goes
  // out as written. Every whole value is masked in each.
  const whole =
    (media: boolean): Bytes =>
    (data) => {
      const redactor = bytesRedactor(hide);
      const out = redactor.push(data);
      return Buffer.concat([out, media ? redactor.end() : redactor.close(VALUE_START)]);
    };
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (!isRecord(value)) return value;
    const field = blockField(value);
    const out = Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, walk(inner)]));
    const bytes = field === undefined ? undefined : value[field];
    if (field === undefined || typeof bytes !== "string") return out;
    return { ...out, [field]: masked(hide, whole(field === "data"), bytes) };
  };
  // The fold stores a chunk without a string terminalId under the id "", so it shares that one.
  const terminal = (update: Readonly<Record<string, unknown>>, sessionId: unknown) => {
    const given = update["terminalId"];
    const id = typeof given === "string" ? given : "";
    const data = update["data"];
    if (typeof data !== "string") return update;
    const held = terminals.get(id) ?? { stream: terminalStream(hide), sessionId };
    terminals.set(id, held);
    return { ...update, data: masked(hide, held.stream.push, data) };
  };
  const rewrite = (line: string, frame: Readonly<Record<string, unknown>>): string => {
    const params = frame["params"];
    const update = isRecord(params) ? params["update"] : undefined;
    if (isRecord(params) && isRecord(update) && update["sessionUpdate"] === "terminal_output_chunk")
      return JSON.stringify({
        ...frame,
        params: { ...params, update: terminal(update, params["sessionId"]) },
      });
    // A v2 terminal_update's `output` replaces the terminal's whole output: masked on its own.
    const output = isRecord(update) ? update["output"] : undefined;
    const snapshot =
      isRecord(params) &&
      isRecord(update) &&
      update["sessionUpdate"] === "terminal_update" &&
      isRecord(output) &&
      typeof output["data"] === "string"
        ? {
            ...frame,
            params: {
              ...params,
              update: {
                ...update,
                output: { ...output, data: masked(hide, whole(false), output["data"]) },
              },
            },
          }
        : frame;
    const walked = JSON.stringify(walk(snapshot));
    return walked === JSON.stringify(frame) ? line : walked;
  };
  let turned = false;
  return {
    line: (line) => {
      // Once a new turn's prompt is sent, the last turn's terminals give out what they hold first.
      const before = turned ? flushed(null, false) : [];
      turned = false;
      const frame = parseJsonLine(line);
      if (frame === undefined) return [...before, line].join("\n");
      const out = rewrite(line, frame);
      const ends = ending(frame);
      const closing = typeof ends === "string";
      return [...before, ...(ends === undefined ? [] : flushed(ends, closing)), out].join("\n");
    },
    turn: () => {
      turned = true;
    },
    flush: () => flushed(null, false).join("\n"),
    end: () => flushed(null, true).join("\n"),
  };
};
