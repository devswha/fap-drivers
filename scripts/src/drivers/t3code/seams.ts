import { systemClock } from "../../core/clock.ts";
import type { Seams } from "./connect.ts";
import { processAlive } from "./server.ts";

// The real network, clock, `t3` command and process table, for the surface and the bridge.

export const systemSeams: Seams = {
  fetch: (url, init) => fetch(url, init),
  clock: systemClock,
  alive: processAlive,
  run: async (argv, env) => {
    const child = Bun.spawn([...argv], {
      env: Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      ),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return { stdout, code };
  },
};
