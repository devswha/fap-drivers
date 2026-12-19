import { asText, isRecord } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";
import type { OmoSdk } from "./omo-runtime.ts";
import { extractPayload, refusalFromTool } from "./tools-answer.ts";
import type { ThreadTools } from "./tools-port.ts";

// The account's devices as this harness places threads on them: who they are from the omo SDK's
// `devices.list` (its `current` row is this machine), and whether each is connected now from the
// thread SDK's listing, whose `devices` carry presence. `devices.list` has no presence yet
// (code-yeongyu/oh-my-openagent#14943); when it does, the second read goes.

export type AccountDevice = {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
  readonly self: boolean;
  readonly platform?: string;
};

const presenceOf = async (threads: ThreadTools): Promise<ReadonlyMap<string, boolean>> => {
  const listed = extractPayload(await threads.thread_list({ all_scope: true })) ?? {};
  if (listed["kind"] !== "ok") throw refusalFromTool("thread_list", listed);
  const rows: unknown = listed["devices"];
  return new Map(
    (Array.isArray(rows) ? rows : []).flatMap((row: unknown) => {
      if (!isRecord(row)) return [];
      const id = asText(row["device"]);
      return id === undefined ? [] : [[id, row["online"] === true] as const];
    }),
  );
};

/** The account's devices, or the typed refusal that stopped either read. */
export const accountDevices = async (
  omo: OmoSdk,
  threads: ThreadTools,
): Promise<AccountDevice[]> => {
  const listed: unknown = await omo.listDevices();
  if (!isRecord(listed) || listed["kind"] !== "ok" || !Array.isArray(listed["value"])) {
    throw isRecord(listed)
      ? refusalFromTool("devices.list", listed)
      : new Refusal("harness_unavailable", "omo's devices.list gave no answer.");
  }
  const rows: unknown[] = listed["value"];
  const online = await presenceOf(threads);
  return rows.flatMap((row) => {
    if (!isRecord(row)) return [];
    const id = asText(row["id"]);
    const name = asText(row["name"]);
    if (id === undefined || name === undefined) return [];
    const self = row["current"] === true;
    const platform = asText(row["platform"]);
    return [
      {
        id,
        name,
        online: self || online.get(id) === true,
        self,
        ...(platform === undefined ? {} : { platform }),
      },
    ];
  });
};
