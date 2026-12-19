import { expect, test } from "bun:test";
import { join } from "node:path";
import type * as Real from "@anthropic-ai/claude-agent-sdk";
import { SDK_PACKAGE, SDK_PIN, SDK_RANGE, type ClaudeSdk } from "../src/drivers/claude-sdk/load.ts";

// The transport loads the SDK at run time and sees it through its own types. `bun check` fails
// this file when the pinned package stops fitting them.
type Surface = Pick<typeof Real, "query" | "forkSession" | "startup">;
const fits: Surface extends ClaudeSdk ? true : false = true;

test("the devDependency is the version the install step pins", async () => {
  const manifest: unknown = await Bun.file(
    join(import.meta.dir, "..", "node_modules", SDK_PACKAGE, "package.json"),
  ).json();

  expect(fits).toBe(true);
  expect(manifest).toMatchObject({ version: SDK_PIN });
  expect(Bun.semver.satisfies(SDK_PIN, SDK_RANGE)).toBe(true);
});
