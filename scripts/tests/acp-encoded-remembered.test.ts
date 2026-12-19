import { expect, test } from "bun:test";
import { HIDDEN } from "../src/core/redaction/redact.ts";
import { terminalStream } from "../src/wire/acp/encoded.ts";

// What a terminal's stream remembers after a flush wrote the mark for a value's start: only the
// length and sha256 of each rest that would complete it, never a character of it, and only until
// the next chunk, the next flush or the terminal's close (sisyphuslabs/omo-harness-skill#244).

const VALUE = "connect-handed-secret-9f3a7c21";
const HEAD = Buffer.from(`KEY=${VALUE.slice(0, 11)}`);
const REST = Buffer.from(`${VALUE.slice(11)} done\n`);

const flushedHead = () => {
  const stream = terminalStream([VALUE]);
  const written = [stream.push(HEAD), stream.flush(false)];
  return { stream, written };
};

test("a flush that marks a value's start remembers lengths and sha256 digests, no text of the value", () => {
  const { stream, written } = flushedHead();
  const remembered = stream.remembered();
  const runs = Array.from({ length: VALUE.length - 3 }, (_, at) => VALUE.slice(at, at + 4));
  expect({
    written: Buffer.concat(written).toString("latin1"),
    rests: remembered.length > 0,
    shapes: remembered.map((rest) => [Object.keys(rest).sort(), typeof rest.length]),
    digests: remembered.every((rest) => rest.digest.length === 32),
    text: remembered.some((rest) => runs.some((run) => Buffer.from(rest.digest).includes(run))),
  }).toEqual({
    written: `KEY=${HIDDEN}`,
    rests: true,
    shapes: remembered.map(() => [["digest", "length"], "number"]),
    digests: true,
    text: false,
  });
});

test("the next chunk that completes the value is covered by the flushed mark and clears the memory", () => {
  const { stream, written } = flushedHead();
  const rest = stream.push(REST);
  expect({
    text: Buffer.concat([...written, rest]).toString("latin1"),
    remembered: stream.remembered(),
  }).toEqual({ text: `KEY=${HIDDEN} done\n`, remembered: [] });
});

test("a chunk that does not complete the value clears the memory", () => {
  const { stream } = flushedHead();
  stream.push(Buffer.from("unrelated output\n"));
  expect(stream.remembered()).toEqual([]);
});

test("the next flush clears the memory", () => {
  const { stream } = flushedHead();
  stream.flush(false);
  expect(stream.remembered()).toEqual([]);
});

test("a terminal's close remembers nothing", () => {
  const stream = terminalStream([VALUE]);
  const written = [stream.push(HEAD), stream.flush(true)];
  expect({
    text: Buffer.concat(written).toString("latin1"),
    remembered: stream.remembered(),
  }).toEqual({ text: `KEY=${HIDDEN}`, remembered: [] });
});

test("a chunk that does not complete the value is stored as before: the flushed start never shows", () => {
  const cases: Readonly<Record<string, readonly string[]>> = {
    unrelated: ["unrelated output\n"],
    "a part of the rest, then other bytes": [VALUE.slice(11, 18), "XYZ\n"],
    "a wrong rest of the right length": [`${VALUE.slice(11, -1)}X done\n`],
  };
  const seen = Object.entries(cases).map(([name, chunks]) => {
    const { stream, written } = flushedHead();
    const rest = chunks.map((each) => stream.push(Buffer.from(each)));
    return [name, Buffer.concat([...written, ...rest, stream.flush(true)]).toString("latin1")];
  });
  expect(seen).toEqual([
    ["unrelated", `KEY=${HIDDEN}unrelated output\n`],
    ["a part of the rest, then other bytes", `KEY=${HIDDEN}${VALUE.slice(11, 18)}XYZ\n`],
    ["a wrong rest of the right length", `KEY=${HIDDEN}${VALUE.slice(11, -1)}X done\n`],
  ]);
});
