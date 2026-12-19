import { isRecord } from "../core/disk/files.ts";
import {
  acpBench,
  calls,
  onV2,
  paramsOf,
  RESUMABLE_V1,
  resumable,
  surfaceOf,
  surfaceRow,
} from "./acp-kit.ts";
import { judge, probe, required, startThread, type Check, type Kit } from "./clause.ts";

// A01-NEGOTIATE: the surface asks the version it pins, an agent serving none of the host's answers
// -32022 and leaves the surface unusable, and an answer naming another version is refused.

type Conditions = (readonly [boolean, string])[];

// v2: an agent asked for v2 that answers v1 is the v1 surface's, so this one refuses at create.
// v1: an agent that answers v2 to a v1 runner ends the turn acp_version_changed.
const otherVersion = async (kit: Kit): Promise<Conditions> => {
  if (onV2(kit)) {
    const older = acpBench(kit, "older", { caps: RESUMABLE_V1, versions: [1] });
    await older.serving;
    const refused = await older.client.thread_create({
      ...older.create,
      harness: kit.driver.id,
      prompt: probe("v1 only"),
    });
    const code = refused.kind === "error" ? refused.error.code : "ok";
    return [
      [code === "unsupported", `an agent that answers v2 with v1 was answered ${code} on acp-v2`],
    ];
  }
  const changed = acpBench(kit, "changed", { caps: RESUMABLE_V1, version: 2 });
  const other = await startThread(kit, changed, { prompt: probe("negotiate changed") });
  const refused = required(await changed.result(other, "t0001"), "the turn on a changed version");
  return [
    [refused.status === "error", `a turn the agent answered v2 ended ${refused.status}`],
    [
      refused.error_kind === "acp_version_changed",
      `its error_kind is ${String(refused.error_kind)}`,
    ],
  ];
};

export const negotiate: Check = async (kit) => {
  const pinned = acpBench(kit, "pinned", { caps: resumable(kit) });
  const thread = await startThread(kit, pinned, { prompt: probe("negotiate") });
  const ok = required(await pinned.result(thread, "t0001"), "the turn");
  const sent = paramsOf(calls(pinned.facts(), "initialize").at(-1));
  const pinnedTo = onV2(kit) ? 2 : 1;
  // An agent that serves no version the host pins answers -32022: its surface is unusable.
  const older = acpBench(kit, "unserved", { caps: resumable(kit), versions: [7] });
  const unserved = await surfaceRow(older, kit.driver.id, surfaceOf(kit));
  return judge(
    [
      [
        unserved?.available === false && unserved.reason === "probe_failed",
        `an agent answering -32022 left the surface ${unserved?.reason ?? "available"}`,
      ],
      [ok.status === "success", `the turn on v${pinnedTo} ended ${ok.status}`],
      [sent["protocolVersion"] === pinnedTo, `initialize asked ${String(sent["protocolVersion"])}`],
      [isRecord(sent[onV2(kit) ? "info" : "clientInfo"]), "initialize named no client info"],
      ...(await otherVersion(kit)),
    ],
    "the pinned version is asked; another answer is refused",
  );
};
