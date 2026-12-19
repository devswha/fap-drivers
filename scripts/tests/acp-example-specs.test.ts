import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { acpDriver } from "../src/driver-kit/acp.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { parseSpec } from "../src/driver-kit/fap-spec.ts";

// The example ACP spec files (plan D8): each parses, builds a driver on the generic wire, and maps
// each preset it offers to the mode the agent itself names, as read from the agent's own answer
// (the recordings for Gemini CLI, OpenCode and codex-acp 2.13.0).

const DIR = join(import.meta.dir, "..", "examples", "acp");
const MODES: Readonly<Record<string, readonly string[]>> = {
  "gemini-acp": ["default", "autoEdit", "yolo", "plan"],
  "codex-acp": ["read-only", "workspace-write", "agent", "agent-full-access"],
};

for (const name of readdirSync(DIR).filter((file) => file.endsWith(".json")))
  test(`examples/acp/${name} is a sound spec whose presets name the agent's own modes`, () => {
    const spec = parseSpec(readFileSync(join(DIR, name), "utf8"));
    if ("reason" in spec) throw new Error(spec.reason);
    expect(`${spec.id}.json`).toBe(name);
    const driver = acpDriver(spec, kit);
    expect(driver.surfaces?.map((surface) => surface.id)).toEqual(
      (spec.acp?.versions ?? [1]).map((version) => `acp-v${version}`),
    );
    const modes = Object.values(spec.acp?.presets ?? {}).map(
      (map) => map?.mode ?? map?.config?.["mode"],
    );
    expect(modes.every((mode) => typeof mode === "string" && MODES[spec.id]?.includes(mode))).toBe(
      true,
    );
  });

// The built-in claude-acp names claude-agent-acp 0.113.0's own modes. read-only is `default`, not
// `plan`: Claude Code's plan mode was measured running a command without asking, while `default`
// sends every call it cannot prove read-only to a permission request the preset declines.
test("claude-acp maps each preset to a mode claude-agent-acp 0.113.0 serves, read-only to default", () => {
  const spec = parseSpec(
    readFileSync(join(import.meta.dir, "..", "src", "drivers", "claude-acp.json"), "utf8"),
  );
  if ("reason" in spec) throw new Error(spec.reason);
  const modes = Object.fromEntries(
    Object.entries(spec.acp?.presets ?? {}).map(([preset, map]) => [
      preset,
      map?.mode ?? map?.config?.["mode"],
    ]),
  );
  expect(modes).toEqual({
    "full-access": "bypassPermissions",
    "accept-edits": "acceptEdits",
    auto: "auto",
    "read-only": "default",
  });
});

// The built-in opencode names OpenCode 1.19.6's own modes, as its session/new answers them (code-yeongyu/fap-drivers#13).
test("opencode maps full-access to build and read-only to plan, the modes OpenCode 1.19.6 lists", () => {
  const spec = parseSpec(
    readFileSync(join(import.meta.dir, "..", "src", "drivers", "opencode.json"), "utf8"),
  );
  if ("reason" in spec) throw new Error(spec.reason);
  expect(spec.id).toBe("opencode");
  expect(spec.command).toEqual(["opencode", "acp"]);
  expect(
    Object.fromEntries(
      Object.entries(spec.acp?.presets ?? {}).map(([preset, map]) => [
        preset,
        map?.config?.["mode"],
      ]),
    ),
  ).toEqual({ "full-access": "build", "read-only": "plan" });
});
