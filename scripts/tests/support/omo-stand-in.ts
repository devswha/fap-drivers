import { chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { connect } from "../../sdk.ts";
import { clientOf } from "../../src/connect.ts";
import { resolveSettings } from "../../src/core/env-secrets/env.ts";
import type { SteerClock } from "../../src/core/calls/send.ts";
import { clientScope, closeClient } from "../../src/link/scope.ts";
import { KIT_ENV } from "../../src/conformance/protocol.ts";
import { testEnv } from "./client.ts";
import { STAND_IN_ENV } from "./fake-omo-sdk.ts";
import { omoSdk } from "./omo-rig.ts";
import type { Rig } from "./rig.ts";

// The fake omo with one of its SDK calls standing in: after the fake ran it (`ran`) or without
// running it, the call answers what it is told, or loses its answer (the SDK's call throws): the
// answer a real omo gives when its delivery is in doubt. The omo driver reaches the relay through
// omo's thread SDK (fake-omo-sdk.ts), so the stand-in names the SDK call a CLI verb stood for.

export const FAKE_OMO = join(import.meta.dir, "fake-omo.ts");

/** What one SDK call answers instead (fake-omo-sdk.ts STAND_IN_ENV). */
export type StandIn = {
  readonly call: string;
  readonly ran: boolean;
  readonly answer?: string;
  readonly keep?: boolean;
  readonly record?: string;
  readonly lock?: string;
  readonly hold?: string;
  readonly idle?: string;
  readonly replace?: { readonly text: string; readonly done: string };
};

const specFile = (rig: Rig): string => join(rig.base, "stand-in.json");

/** Sets what SDK calls answer instead, for every client of the rig's stand-in omo. */
export const standInCall = (rig: Rig, ...specs: readonly StandIn[]): void => {
  writeFileSync(specFile(rig), JSON.stringify(specs));
};

const CALLS: Readonly<Record<string, string>> = {
  "remote interrupt": "interrupt",
  "remote close": "close",
  "remote model": "set_model",
  "--steer": "steer",
};

/**
 * Stands in for the SDK call `match` names (a CLI verb, or `--steer`): runs the fake's call or
 * not, then answers `stdout` as its typed result, or loses the answer when there is none. Set on
 * the rig, for every client of it. Answers this rig's own omo to pass as
 * `bins.omo`, the fake behind it, which a test may replace with a wrapper of its own.
 */
export const standInOmo = (
  rig: Rig,
  match: string,
  ran: boolean,
  answer: { readonly stdout?: string; readonly code: number },
): string => {
  const call = CALLS[match];
  if (call !== undefined) {
    standInCall(rig, {
      call,
      ran,
      ...(answer.stdout === undefined ? {} : { answer: answer.stdout }),
    });
  }
  // The fake omo ships its SDKs: every client of the rig finds them in its runtime, and reads
  // what its calls answer instead from the rig's file, at each call (standInCall).
  for (const [name, value] of Object.entries(omoSdk(rig))) rig.set(name, value);
  rig.set(STAND_IN_ENV, `@${specFile(rig)}`);
  const path = join(rig.base, "stand-in-omo");
  writeFileSync(path, `#!/bin/sh\nexec "${FAKE_OMO}" "$@"\n`);
  chmodSync(path, 0o755);
  return path;
};

/** Every session the fake omo holds, as stored: what its sessions were sent. */
export const sessionText = (): string => {
  const dir = dirname(process.env[KIT_ENV.record] ?? "");
  return readdirSync(dir)
    .filter((name) => /^fake-relay-.+\.json$/.test(name))
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("\n");
};

/** A client of the rig's stand-in omo; with `steerClock`, its steers' deadlines are read from it. */
export const omoClient = (rig: Rig, omo: string, steerClock?: SteerClock) => {
  const options = {
    env: { ...testEnv(rig), ...omoSdk(rig), FAP_DRIVERS_RELAY_POLL_MS: "0" },
    home: rig.base,
    bins: { omo },
  };
  if (steerClock === undefined) return connect(options);
  const client = clientOf({ ...resolveSettings(options), client: clientScope(), steerClock });
  return { ...client, close: () => closeClient(client.settings) };
};
