import { afterEach, beforeEach, expect, test } from "bun:test";
import { HIDDEN } from "../src/core/redaction/redact.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { ESCAPE_SHAPES, type EscapeShape } from "./support/escape-shapes.ts";
import {
  childStderr,
  MODES,
  NAME,
  recoverable,
  TURNS,
  turnFile,
  twoTurns,
} from "./support/two-turns.ts";

// A handed value a child writes where only a JSON reader gives it back (support/escape-shapes.ts)
// is in no sink on either turn, on stdout and on stderr, with a print and an rpc harness. The
// masked text keeps everything around the value as the child wrote it: the log prefix, the
// indentation, the spacing and a big integer beside the value, byte for byte.

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.release();
  rig.dispose();
});

const SHAPES = Object.keys(ESCAPE_SHAPES).filter(
  (shape): shape is EscapeShape => shape in ESCAPE_SHAPES,
);

const masked = (shape: EscapeShape, turn: string): string =>
  shape === "upper"
    ? `${turn} log: {"data":"${HIDDEN}"}\n`
    : `${ESCAPE_SHAPES[shape].lines(turn, HIDDEN).join("\n")}\n`;

for (const mode of MODES) {
  for (const shape of SHAPES) {
    const { value } = ESCAPE_SHAPES[shape];
    test(`${mode}: a handed value a child writes as ${shape} JSON on stdout and stderr is in no sink and the text around it is kept, on both turns`, async () => {
      const prefix = `sample ${shape} ${NAME}`;
      const turned = await twoTurns(rig, mode, value, `${prefix} t0001`, `${prefix} t0002`);

      expect(turned.statuses).toEqual(["success", "success"]);
      expect(recoverable(turned.everything, value)).toBe(false);
      for (const [index, turn] of TURNS.entries()) {
        const raw = turnFile(turned, turn, "raw.ndjson");
        const spill = mode === "rpc" ? [turned.spills[index] ?? ""] : [];
        for (const stream of [raw, ...spill, childStderr(turned, mode, turn)]) {
          expect(stream).toContain(masked(shape, turn));
          expect(recoverable(stream, value)).toBe(false);
        }
      }
    }, 60_000);
  }
}
