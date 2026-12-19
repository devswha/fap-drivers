import { expect, spyOn, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { readJson, writeJson } from "../src/core/disk/files.ts";
import { processStart } from "../src/core/process/lock.ts";
import * as tail from "../src/core/disk/tail.ts";
import { clientFor, ok, quiet } from "./support/client.ts";
import { makeRig } from "./support/rig.ts";

for (const changed of ["renamed", "reused", "closed"] as const) {
  test(`keyed send returns its original owner after target is ${changed}`, async () => {
    const rig = makeRig();
    const client = clientFor(rig);
    try {
      const { thread } = ok(await client.thread_create({ harness: "echo", name: "mail" })).thread;
      const params = {
        thread: changed === "closed" ? thread : "mail",
        message: "once",
        idempotency_key: "k",
      };
      const first = ok(await client.thread_send(params));
      await quiet(client, thread);
      if (changed === "closed") ok(await client.thread_close({ thread }));
      else ok(await client.thread_rename({ thread, name: "former" }));
      if (changed === "reused") ok(await client.thread_create({ harness: "echo", name: "mail" }));
      expect(first).toMatchObject({ thread, turn_id: "t0001", delivery: "new_turn" });
      expect(ok(await client.thread_send(params))).toEqual(first);
      expect(
        rig
          .fake()
          .filter((line) => line.kind === "stdin")
          .map((line) => line.text),
      ).toEqual(["once"]);
    } finally {
      rig.dispose();
    }
  });
}

// The replay must answer from the published slot without waiting for the live caller that holds
// the key: a wait on the key folder is what blocking on that caller looks like, so the replay is
// raced against the first such wait instead of a clock.
test("a published slot repairs a still-live caller's incomplete index", async () => {
  const rig = makeRig();
  const client = clientFor(rig);
  const index = join(client.settings.stateDir, "idempotency");
  const blocked = Promise.withResolvers<"blocked on the caller's key">();
  const watch = tail.watchPaths;
  const spy = spyOn(tail, "watchPaths").mockImplementation((paths, ...rest) => {
    const changes = watch(paths, ...rest);
    if (!paths.includes(index)) return changes;
    return {
      ...changes,
      next: () => {
        blocked.resolve("blocked on the caller's key");
        return changes.next();
      },
    };
  });
  try {
    const { thread } = ok(await client.thread_create({ harness: "echo" })).thread;
    const params = { thread, message: "once", idempotency_key: "k" };
    const first = ok(await client.thread_send(params));
    await quiet(client, thread);
    const path = join(index, readdirSync(index)[0] ?? "");
    const complete = await readJson(path);
    await writeJson(path, {
      fingerprint: complete?.["fingerprint"],
      pending: process.pid,
      started_at: await processStart(process.pid),
    });
    const replay = client.thread_send(params);
    try {
      const answered = await Promise.race([replay, blocked.promise]);
      expect(answered === "blocked on the caller's key" ? answered : ok(answered)).toEqual(first);
    } finally {
      await writeJson(path, complete);
      await replay;
    }
  } finally {
    spy.mockRestore();
    rig.dispose();
  }
});

for (const op of ["create", "rename"] as const) {
  test(`${op}: confirmed key replays the original view without undoing a later rename`, async () => {
    const rig = makeRig();
    const client = clientFor(rig);
    try {
      const create = () =>
        client.thread_create({ harness: "echo", name: "created", idempotency_key: "c" });
      const created = ok(await create());
      const { thread } = created.thread;
      const rename = () => client.thread_rename({ thread, name: "before", idempotency_key: "r" });
      const first = op === "create" ? created : ok(await rename());
      ok(await client.thread_rename({ thread, name: "after" }));
      const replay = op === "create" ? ok(await create()) : ok(await rename());
      expect(replay).toEqual(first);
      expect(ok(await client.thread_read({ thread })).thread.name).toBe("after");
    } finally {
      rig.dispose();
    }
  });
}
