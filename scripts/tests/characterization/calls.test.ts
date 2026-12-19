import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Harness } from "../../sdk.ts";
import type { Json } from "../../src/core/disk/files.ts";
import { ok } from "../support/client.ts";
import { exitedPid } from "../support/exit-witness.ts";
import { baseline, compare, logComplete } from "./baseline.ts";

const create = { harness: "echo", name: "sample", parent: "none" } as const;
const call = <T extends Json>(
  initial: T,
  invoke: (client: Harness, params: T) => Promise<object>,
  invalid: Json,
) => ({
  initial,
  invalid,
  sdk: (client: Harness, extra: Json) => invoke(client, { ...initial, ...extra }),
});
const calls = {
  harnesses: call({}, (c, p) => c.harnesses(p), { account: 1 }),
  models: call({ harness: "listed" }, (c, p) => c.models(p), { refresh: 1 }),
  thread_create: call(create, (c, p) => c.thread_create(p), { parent: 1 }),
  thread_list: call({}, (c, p) => c.thread_list(p), { state: 1 }),
  thread_read: call({ thread: "sample" }, (c, p) => c.thread_read(p), {}),
  thread_send: call({ thread: "sample", message: "hello" }, (c, p) => c.thread_send(p), {}),
  thread_interrupt: call({ thread: "sample" }, (c, p) => c.thread_interrupt(p), {}),
  thread_close: call({ thread: "sample" }, (c, p) => c.thread_close(p), {}),
  thread_rename: call({ thread: "sample", name: "renamed" }, (c, p) => c.thread_rename(p), {}),
  thread_set_model: call({ thread: "sample", model: "m2" }, (c, p) => c.thread_set_model(p), {}),
  thread_set_reasoning: call(
    { thread: "sample", level: "high" } as const,
    (c, p) => c.thread_set_reasoning(p),
    {},
  ),
  fleet_local: call({}, (c, p) => c.call("fleet_local", p), { include_archived: 1 }),
};

for (const [op, spec] of Object.entries(calls)) {
  const addressed = "thread" in spec.initial;
  const cases = [
    ["accepted", {}],
    ["unknown parameter: details.accepted", { surprise: true }],
    addressed
      ? (["missing thread", { thread: "absent" }] as const)
      : (["invalid value", spec.invalid] as const),
  ] as const;
  for (const [name, extra] of cases) {
    test(`${op}: ${name}`, async () => {
      for (const face of ["sdk", "cli"]) {
        const rig = baseline();
        try {
          if (addressed && name === "accepted") ok(await rig.client.thread_create(create));
          const result = async (): Promise<unknown> => {
            if (face === "sdk")
              return JSON.parse(rig.normal(JSON.stringify(await spec.sdk(rig.client, extra))));
            const { stdout, code } = await rig.cli(["call", op, "-"], {
              ...spec.initial,
              ...extra,
            });
            expect(code).toBe(0);
            return JSON.parse(stdout);
          };
          const answer = await result();
          expect(answer).toMatchObject(
            name === "accepted"
              ? { kind: "ok" }
              : {
                  kind: "error",
                  error: { code: name === "missing thread" ? "not_found" : "invalid_arguments" },
                },
          );
          // A client given env cannot probe a shared server. A plain CLI client can.
          await compare(
            op,
            op === "harnesses" && name === "accepted" ? `${name}/${face}` : name,
            answer,
          );
        } finally {
          await rig.dispose();
        }
      }
    });
  }
}

for (const fact of ["events", "files", "receipt keys"]) {
  test(fact, async () => {
    const rig = baseline();
    try {
      const {
        thread: { thread },
      } = ok(await rig.client.thread_create(create));
      const receipt = ok(await rig.client.thread_send({ thread, message: "hello" }));
      await logComplete(rig.client, thread);
      expect(ok(await rig.client.thread_read({ thread })).turn).toMatchObject({
        status: "success",
        response: "echo: hello",
      });
      if (fact === "events") {
        const kinds = [];
        for await (const e of rig.client.events({ thread, until_idle: true, replay: true }))
          kinds.push(e.kind);
        await compare("state", fact, kinds);
        const result = await rig.cli(["events", thread, "--replay", "--until-idle"]);
        expect(result.code).toBe(0);
        expect(
          result.stdout
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line).kind),
        ).toEqual(kinds);
      } else if (fact === "files") {
        // turn_ended is logged before the runner releases its seat in writers.sqlite, so the
        // layout is read once every runner of the thread has exited, not mid-transaction.
        const dir = join(rig.client.settings.stateDir, "threads", thread);
        for (const name of await readdir(dir)) {
          if (!/^runner\.\d+\.json$/.test(name)) continue;
          const lock: unknown = JSON.parse(await readFile(join(dir, name), "utf8"));
          const pid =
            typeof lock === "object" && lock !== null && "pid" in lock ? lock.pid : undefined;
          if (typeof pid === "number") await exitedPid(pid);
        }
        const entries = await readdir(rig.client.settings.stateDir, {
          recursive: true,
          withFileTypes: true,
        });
        const paths = entries
          .filter((e) => e.isFile())
          .map((e) =>
            rig.normal(join(e.parentPath, e.name).slice(rig.client.settings.stateDir.length + 1)),
          )
          .sort();
        await compare("state", fact, paths);
      } else await compare("state", fact, Object.keys(receipt).sort());
    } finally {
      await rig.dispose();
    }
  });
}
