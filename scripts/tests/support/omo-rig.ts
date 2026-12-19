import { readFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../../sdk.ts";
import { KIT_ENV, parseFacts } from "../../src/conformance/protocol.ts";
import { isRecord } from "../../src/core/disk/files.ts";
import { testEnv } from "./client.ts";
import { omoRuntime } from "./fake-omo-sdk.ts";
import type { Rig } from "./rig.ts";

// What the omo driver's tests share: the fake omo, the recorded relay's ids, a client on the rig,
// and readers of what the fakes recorded.

export const FAKE = join(import.meta.dir, "fake-omo.ts");
export const DEVICE = "00000000000040008000000000000002";
// The device the recorded roster marks as this machine's own.
export const SELF = "00000000000040008000000000000001";
export const RECORDED_ID = "00000000-0000-4000-8000-000000000001";
// The session as every relay step names it: on the device that holds it.
export const ON_DEVICE = `${DEVICE}/${RECORDED_ID}`;
export const MODEL = "anthropic/claude-opus-5-5";
export const PROMPT = "Reply with exactly the single word: pong";
// The fake answers at once, so the driver's sessions read must not wait on a real clock.
export const INSTANT = { FAP_DRIVERS_RELAY_POLL_MS: "0" };

/** omo's runtime as the fake omo ships it: the SDK stand-ins, answering from the fake relay. */
export const omoSdk = (rig: Rig): Record<string, string> => ({
  FAP_DRIVERS_OMO_RUNTIME: omoRuntime(join(rig.base, "omo-runtime")),
});

/** The environment of a client whose omo is the fake: its CLI, and its SDKs in omo's runtime. */
export const omoEnv = (rig: Rig): Record<string, string> => ({
  ...testEnv(rig),
  ...INSTANT,
  ...omoSdk(rig),
});

/** A client on the rig whose omo is the fake; the rig's switches are read when it connects. */
export const connectOmo = (rig: Rig, omo: string = FAKE): Harness =>
  connect({ env: omoEnv(rig), home: rig.base, bins: { omo } });

export const threadDirOf = (rig: Rig, thread: string): string =>
  join(rig.base, "state", "threads", thread);

const recorded = (): string => readFileSync(process.env[KIT_ENV.record] ?? "", "utf8");

export type Call = { readonly method: string; readonly args: Readonly<Record<string, unknown>> };

/** What the driver asked omo's SDKs, in order, as the SDK stand-in recorded it. */
export const calls = (): Call[] =>
  recorded()
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord)
    .filter((fact) => fact["kind"] === "call")
    .flatMap((fact) => {
      const argv = Array.isArray(fact["argv"]) ? fact["argv"].map(String) : [];
      const args = isRecord(fact["args"]) ? fact["args"] : {};
      return argv[0] === "sdk" ? [{ method: argv[1] ?? "", args }] : [];
    });

export const named = (method: string): Call["args"][] =>
  calls().flatMap((call) => (call.method === method ? [call.args] : []));

/** How many times a message reached a session: the fake records each delivery's input once. */
export const delivered = (text: string): number =>
  parseFacts(recorded()).filter((fact) => fact.kind === "stdin" && fact.text === text).length;
