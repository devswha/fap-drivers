import { expect, test } from "bun:test";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { savePointer, loadPointers } from "../src/device/pointers.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";
import { ok } from "./support/client.ts";
test("reach and tools list only the caller's scope; a narrow miss does not retire the pointer", async () => {
  const rig = makeRig();
  try {
    const reach = makeReach(rig, "hc");
    const input = join(rig.base, "list-args");
    const PATH = reach.program(
      "hc",
      `if [ "$1" = exec ]; then cat > '${input}'; echo '{"kind":"ok","threads":[]}'; else exec '${join(rig.base, "reach-bin", "hc")}' "$@"; fi`,
    );
    const scope: unknown[] = [];
    const client = connect({
      env: { ...reach.env, PATH },
      home: rig.base,
      tools: {
        ...toolsWith([]),
        thread_list: async (args) => {
          scope.push(args["all_scope"]);
          return { details: { result: { kind: "ok", threads: [] } } };
        },
      },
    });
    for (const kind of ["reach", "omo-threads"] as const) {
      const base = {
        id: Bun.randomUUIDv7(),
        thread: Bun.randomUUIDv7(),
        device: "peer",
        harness: "echo",
        name: kind,
        idempotency_key: kind,
        state: "open",
        last_seen: null,
      } as const;
      await savePointer(
        client.settings.stateDir,
        kind === "reach" ? { ...base, kind, reach: "hc" } : { ...base, kind },
      );
    }
    for (const all_scope of [false, undefined, true]) {
      const listed = ok(await client.thread_list(all_scope === undefined ? {} : { all_scope }));
      const transported: unknown = await Bun.file(input).json();
      expect(transported).toMatchObject({ all_scope: all_scope === true });
      expect(scope.at(-1)).toBe(all_scope === true);
      expect(listed.threads).toEqual([]);
      expect((await loadPointers(client.settings.stateDir)).map((p) => p.state)).toEqual(
        all_scope ? ["gone", "gone"] : ["open", "open"],
      );
    }
  } finally {
    rig.dispose();
  }
});
