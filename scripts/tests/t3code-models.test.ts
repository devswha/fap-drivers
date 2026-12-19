import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Host } from "../src/driver-kit/contract.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { t3Surface } from "../src/drivers/t3code/surface.ts";
import { fakeT3, writeRuntime } from "./support/fake-t3-fetch.ts";
import { virtualClock } from "./support/virtual-clock.ts";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(realpathSync(tmpdir()), "t3code-models-"));
  writeRuntime(home);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

// As T3 Code 0.1.13 answers orchestrator_capabilities: a provider it cannot run carries constraints.
const DISABLED = "Provider instance is disabled.";
const CAPABILITIES = {
  runtimeMode: "full-access",
  providers: [
    { providerInstanceId: "omo", models: [{ id: "anthropic/claude-sonnet-5-5" }], constraints: [] },
    { providerInstanceId: "grok", models: [{ id: "grok-build" }], constraints: [DISABLED] },
  ],
};

const refusalFor = async (model: string): Promise<unknown> => {
  const t3 = fakeT3(virtualClock().clock, {
    tools: { orchestrator_capabilities: () => CAPABILITIES },
  });
  const prepare = t3Surface(kit, t3.seams).prepare;
  if (prepare === undefined) throw new Error("the surface has no prepare");
  const host: Host = { env: {}, home, which: () => undefined, state_dir: join(home, "state") };
  const params = {
    cwd: "/work",
    model,
    preset: "full-access",
    add_dirs: [],
    extra_args: [],
  } as const;
  return prepare({ ...params, binary: "/bin/t3" }, host).catch((error: unknown) => error);
};

test("a model only a disabled provider lists is refused with that provider's constraint", async () => {
  const refused = await refusalFor("grok/grok-build");

  expect(refused).toBeInstanceOf(Refusal);
  const body = refused instanceof Refusal ? refused.body : undefined;
  expect(body).toMatchObject({
    code: "model_not_found",
    details: { reason: "provider_unavailable", constraints: [`grok: ${DISABLED}`] },
  });
  expect(body?.message).toContain(DISABLED);
  expect(body?.next_action).toContain(DISABLED);
});

test("a model no provider lists is refused as not listed, and a usable one goes on", async () => {
  const missing = await refusalFor("omo/no-such-model");

  expect(missing instanceof Refusal ? missing.body : undefined).toMatchObject({
    code: "model_not_found",
    details: { reason: "not_listed" },
  });
  expect(await refusalFor("omo/anthropic/claude-sonnet-5-5")).toEqual({ cwd_local: true });
});
