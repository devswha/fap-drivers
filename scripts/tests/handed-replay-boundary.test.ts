import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { envCheck } from "../src/core/env-secrets/env-check.ts";
import { HIDDEN, lineRedactor } from "../src/core/redaction/redact.ts";
import { runThread } from "../src/core/turn-runner/runner.ts";
import { claimTurn, openTurn, readResult, turnFiles } from "../src/core/thread-store/turns.ts";
import { makeRig } from "./support/rig.ts";

for (const shape of ["scalar", "mixed"] as const) {
  test(`masked ${shape} JSON preserves the safe frame and decoded siblings`, () => {
    const frame =
      shape === "scalar"
        ? '"\\u006cavender"'
        : '{"size":12345678,"name":"\\u006cavender","keep":42}';
    const redactor = lineRedactor(["lavender", "12345678"]);
    const out =
      redactor.push(frame.slice(0, 7)) + redactor.push(frame.slice(7) + "\n") + redactor.end();
    // A value standing as a bare JSON number reaches past any string's content: the mixed frame
    // becomes the safe record, still JSON.
    expect(JSON.parse(out)).toEqual(shape === "scalar" ? HIDDEN : [null]);
  });
}

test("a fresh runner declines a protected recording whose text deltas require folding", async () => {
  const rig = makeRig();
  try {
    const dir = await rig.thread({ mode: "print" });
    const { turn_id } = await openTurn(dir, {
      message: "color",
      model: "m1",
      env: envCheck({ COLOR: "lavender" }),
    });
    await claimTurn(dir, turn_id);
    const redact = lineRedactor(["lavender"]);
    const frames = [
      { type: "text", text: "lave" },
      { type: "text", text: "nder" },
      { type: "done" },
    ];
    writeFileSync(
      turnFiles(dir, turn_id).raw,
      redact.push(frames.map((f) => JSON.stringify(f)).join("\n")) + redact.end(),
    );
    await runThread(dir);
    expect(await readResult(dir, turn_id)).toMatchObject({ status: "lost", response: "" });
  } finally {
    rig.dispose();
  }
});
