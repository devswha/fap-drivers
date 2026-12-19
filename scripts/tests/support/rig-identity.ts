import { hasCode } from "../../src/core/disk/files.ts";
import {
  identify,
  oneReading,
  processLiveness,
  type Identity,
} from "../../src/core/process/process-identity.ts";
import { safeSignal } from "./safe-signal.ts";

export type RecordsByPid = ReadonlyMap<number, readonly (string | undefined)[]>;

const identity = (value: unknown): value is Identity =>
  value === "same" || value === "gone" || value === "unknown";

// Dispose is synchronous. Read all starts in one bounded child, retaining completed answers
// even when a different PID's lookup stalls. oneReading shares a start lookup across generations.
export const identifyRecords = (byPid: RecordsByPid): ReadonlyMap<number, readonly Identity[]> => {
  if (byPid.size === 0) return new Map();
  const looked = Bun.spawnSync([process.execPath, import.meta.path], {
    env: process.env,
    stdin: Buffer.from(JSON.stringify([...byPid])),
    stdout: "pipe",
    stderr: "ignore",
    timeout: 10_000,
  });
  const answers = new Map<number, readonly Identity[]>();
  for (const line of looked.stdout.toString().trimEnd().split("\n")) {
    if (line === "") continue;
    try {
      const entry: unknown = JSON.parse(line);
      if (!Array.isArray(entry)) continue;
      const [pid, verdicts]: readonly unknown[] = entry;
      if (
        typeof pid === "number" &&
        Array.isArray(verdicts) &&
        verdicts.length === byPid.get(pid)?.length &&
        verdicts.every(identity)
      ) {
        answers.set(pid, verdicts);
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return answers;
};

if (import.meta.main) {
  const records: readonly (readonly [number, readonly (string | null)[]])[] = JSON.parse(
    await Bun.stdin.text(),
  );
  const alive = (pid: number) => {
    try {
      return safeSignal(pid, 0);
    } catch (error) {
      if (hasCode(error, "ESRCH")) return false;
      if (hasCode(error, "EPERM")) return true;
      throw error;
    }
  };
  await Promise.all(
    records.map(([pid, starts]) =>
      oneReading(async () => {
        const results = await Promise.all(
          starts.map((start) =>
            identify(pid, start ?? undefined, { ...processLiveness, alive }).catch(() => "unknown"),
          ),
        );
        console.log(JSON.stringify([pid, results]));
      }),
    ),
  );
}
