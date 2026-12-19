import { expect, test } from "bun:test";
import { isRecord } from "../src/core/disk/files.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { inputs } from "../src/ops/fields.ts";
import { parseInput } from "../src/ops/parse.ts";
import { problems } from "../vendor/surface/index.ts";

const THREAD = "01a21400-0000-7000-8000-0000000000a1";

const refusal = (run: () => unknown): string | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    if (error instanceof Refusal) return error.message;
    throw error;
  }
};

test.each([
  ["thread_read", "wait_ms", 1, 600_000],
  ["thread_close", "wait_ms", 1, 600_000],
  ["thread_read", "max_bytes", 1, 1_048_576],
] as const)(
  "%s publishes %s as an integer from %d to %d, and both readers refuse every value outside it",
  (op, field, minimum, maximum) => {
    const input = inputs[op];
    const outside = [minimum - 1, maximum + 1, 1.5];

    const properties = input.json["properties"];
    const published = isRecord(properties) ? properties[field] : undefined;
    const parsed = outside.map((value) =>
      refusal(() => parseInput(input, { thread: THREAD, [field]: value })),
    );
    const validated = outside.map(
      (value) => problems(input.json, { thread: THREAD, [field]: value }).length > 0,
    );

    expect(published).toMatchObject({ type: "integer", minimum, maximum });
    expect(parsed).toEqual(
      outside.map(() => `${field} must be an integer from ${minimum} to ${maximum}.`),
    );
    expect(validated).toEqual([true, true, true]);
    expect(refusal(() => parseInput(input, { thread: THREAD, [field]: maximum }))).toBeUndefined();
  },
);
