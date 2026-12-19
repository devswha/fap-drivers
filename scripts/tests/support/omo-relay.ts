import { readFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../../sdk.ts";
import { KIT_ENV } from "../../src/conformance/protocol.ts";
import { isRecord } from "../../src/core/files.ts";
import { testEnv } from "./client.ts";
import type { Rig } from "./rig.ts";

export const FAKE_OMO = join(import.meta.dir, "fake-omo.ts");
export const DEVICE = "00000000000040008000000000000002";
export const RECORDED_ID = "00000000-0000-4000-8000-000000000001";
export const MODEL = "anthropic/claude-opus-5-5";
export const PROMPT = "Reply with exactly the single word: pong";
// The fake answers at once, so the driver's sessions read must not wait on a real clock.
export const INSTANT = { OMO_HARNESS_RELAY_POLL_MS: "0" };

export const connectRelay = (rig: Rig): Harness =>
  connect({ env: { ...testEnv(rig), ...INSTANT }, home: rig.base, bins: { omo: FAKE_OMO } });

export const calls = (): string[][] =>
  readFileSync(process.env[KIT_ENV.record] ?? "", "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord)
    .filter((fact) => fact["kind"] === "call")
    .map((fact) => (Array.isArray(fact["argv"]) ? fact["argv"].map(String) : []));

export const named = (verb: string): string[][] => calls().filter((argv) => argv[1] === verb);
