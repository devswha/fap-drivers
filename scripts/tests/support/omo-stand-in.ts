import { chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { connect } from "../../sdk.ts";
import { KIT_ENV } from "../../src/conformance/protocol.ts";
import { testEnv } from "./client.ts";
import type { Rig } from "./rig.ts";

// The fake omo behind a stand-in that changes what one verb answers, after the fake ran it
// (`ran`) or without running it: the answer a real omo gives when its delivery is in doubt.

export const FAKE_OMO = join(import.meta.dir, "fake-omo.ts");

/** A stand-in omo: for argv matching `match`, run the fake (or not), then print and exit as told. */
export const standInOmo = (
  rig: Rig,
  match: string,
  ran: boolean,
  answer: { readonly stdout?: string; readonly code: number },
): string => {
  const path = join(rig.base, "stand-in-omo");
  const run = ran ? `"${FAKE_OMO}" "$@" >/dev/null 2>&1; ` : "";
  const print = answer.stdout === undefined ? "" : `echo '${answer.stdout}'; `;
  writeFileSync(
    path,
    `#!/bin/sh\ncase "$*" in *"${match}"*) ${run}${print}exit ${answer.code};; esac\nexec "${FAKE_OMO}" "$@"\n`,
  );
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

export const omoClient = (rig: Rig, omo: string) =>
  connect({
    env: { ...testEnv(rig), OMO_HARNESS_RELAY_POLL_MS: "0" },
    home: rig.base,
    bins: { omo },
  });
