import { isRecord } from "../core/disk/files.ts";
import type { ThreadEvent } from "../core/events/progress.ts";
import { ERROR_CODES, Refusal } from "../core/primitives/result.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import type { Streamed } from "../link/host.ts";
import { PROTOCOL, outdatedSkill } from "./protocol.ts";
import { quote, runOn } from "./reach.ts";
import { REMOTE_CLI, TOOL_PATH, unavailable } from "./remote.ts";
import { deliveredOf, streamFailure } from "./subscription.ts";

type Read = {
  readonly seq: number;
  readonly active: boolean;
  readonly events: readonly ThreadEvent[];
};

export type ReadBatch = (
  device: string,
  specs: readonly Streamed[],
  wait: number,
  signal: AbortSignal,
  since: string,
) => Promise<{ readonly rows: readonly (Read | Refusal)[]; readonly token: string }>;

export const pollManyOn =
  (settings: Settings): ReadBatch =>
  async (device, specs, wait, signal, since) => {
    const output = await runOn(settings, {
      device,
      script: `${TOOL_PATH}; exec bun ${REMOTE_CLI} stream poll-many --protocol ${PROTOCOL} --wait-ms ${wait} --wake-since ${quote(since)}`,
      stdin: JSON.stringify(specs),
      timeout_s: 120,
      signal,
    });
    if (
      output.exit_code === 2 &&
      !output.stdout.trim() &&
      /\bunknown\b.*\bpoll-many\b/i.test(output.stderr)
    )
      throw outdatedSkill(device);
    if (output.exit_code !== 0) throw streamFailure(settings, device, output);
    const invalid = () => unavailable(device, "Invalid stream poll-many response.");
    let rows: unknown;
    try {
      rows = JSON.parse(output.stdout);
    } catch (error) {
      if (error instanceof SyntaxError) throw invalid();
      throw error;
    }
    if (!Array.isArray(rows) || rows.length !== specs.length) throw invalid();
    let token: string | undefined;
    const results = rows.map((row: unknown, index) => {
      if (!isRecord(row) || row["thread"] !== specs[index]?.thread) throw invalid();
      const error = row["error"];
      if (isRecord(error)) {
        const code = ERROR_CODES.find((known) => known === error["code"]);
        if (!code || typeof error["message"] !== "string") throw invalid();
        return new Refusal(code, error["message"], { details: { device } });
      }
      const { seq, active, events, wake_token } = row;
      if (
        typeof seq !== "number" ||
        !Number.isSafeInteger(seq) ||
        seq < 0 ||
        typeof active !== "boolean" ||
        !Array.isArray(events) ||
        typeof wake_token !== "string" ||
        (token !== undefined && token !== wake_token)
      )
        throw invalid();
      token = wake_token;
      return {
        seq,
        active,
        events: events.map((entry: unknown) => {
          const event = deliveredOf(JSON.stringify(entry));
          if (!event || event.kind === "cursor") throw invalid();
          return event;
        }),
      };
    });
    return { rows: results, token: token ?? since };
  };
