import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { driverFolder } from "../conformance.ts";
import { ok, quiet } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";

for (const fault of ["index", "lost reply", "provisional"] as const) {
  test(`reach steer: ${fault} reconciles the receiver's original follow-up slot`, async () => {
    const rig = makeRig();
    const reach = makeReach(rig, "ssh");
    const drivers = driverFolder(
      join(import.meta.dir, "support", "echo-surfaces.ts"),
      "driver",
      join(rig.base, "surfaces"),
    );
    const env = { OMO_HARNESS_DRIVERS: drivers };
    const far = reach.client(env).device("peer");
    const index = join(rig.base, "state", "forwarded-keys");
    const output = join(rig.base, "receiver-answer");
    const { thread } = ok(await far.thread_create({ harness: "echo-t", name: "one" })).thread;
    const path = reach.program(
      "ssh",
      `out=$("${join(rig.base, "reach-bin", "ssh")}" "$@") || exit $?
printf '%s\\n' "$out" >> "${output}"
${fault === "index" ? `chmod 0555 "${index}"; printf '%s' "$out"` : fault === "lost reply" ? "exit 255" : `echo '{"kind":"ok","thread":"${thread}","status":"pending","delivery":"steer","receipt_path":"pending"}'`}`,
    );
    const input = { thread, message: "once", delivery: "steer", idempotency_key: "same" } as const;
    try {
      const first = await reach
        .client({ ...env, PATH: path })
        .device("peer")
        .thread_send(input);
      await quiet(reach.there, thread);
      const original: unknown = JSON.parse(readFileSync(output, "utf8"));
      expect(original).toMatchObject({ turn_id: "t0001", delivery: "follow_up" });
      if (fault === "index") {
        expect(first).toMatchObject({ kind: "ok", turn_id: "t0001", warning: expect.any(String) });
        chmodSync(index, 0o755);
      } else if (fault === "provisional")
        expect(first).toMatchObject({ kind: "ok", status: "pending" });
      else
        expect(first).toMatchObject({
          kind: "error",
          error: { details: { reason: "delivery_unknown" } },
        });
      const count = reach.starts().length;
      expect(await far.thread_send(input)).toMatchObject({
        kind: "ok",
        thread,
        turn_id: "t0001",
        delivery: "follow_up",
      });
      if (fault === "index") expect(reach.starts()).toHaveLength(count);
      expect(
        rig.fake().filter((e) => e.kind === "stdin" && e.text.includes('"message":"once"')),
      ).toHaveLength(1);
    } finally {
      if (existsSync(index)) chmodSync(index, 0o755);
      await quiet(reach.there, thread);
      rig.dispose();
    }
  }, 60_000);
}

test("reach steer: a receiver whose receipt names another thread is no answer, and nothing is sent again", async () => {
  const rig = makeRig();
  const reach = makeReach(rig, "ssh");
  const drivers = driverFolder(
    join(import.meta.dir, "support", "echo-surfaces.ts"),
    "driver",
    join(rig.base, "surfaces"),
  );
  const env = { OMO_HARNESS_DRIVERS: drivers };
  const far = reach.client(env).device("peer");
  const { thread } = ok(await far.thread_create({ harness: "echo-t", name: "one" })).thread;
  const other = crypto.randomUUID();
  const real = join(rig.base, "reach-bin", "ssh");
  const input = { thread, message: "once", delivery: "steer", idempotency_key: "same" } as const;
  try {
    const lost = reach.program("ssh", `"${real}" "$@" >/dev/null; exit 255`);
    const first = await reach
      .client({ ...env, PATH: lost })
      .device("peer")
      .thread_send(input);
    await quiet(reach.there, thread);
    // Only the receipt lookup is answered falsely: the receipt it carries (its first mention of
    // the thread) names another thread, while the answer still names the right one.
    // Written after the first call: a program of the same name replaces the one before it.
    const lying = reach.program(
      "ssh",
      `case "$*" in *thread_receipt*) "${real}" "$@" | sed "s/${thread}/${other}/";; *) exec "${real}" "$@";; esac`,
    );
    const replay = await reach
      .client({ ...env, PATH: lying })
      .device("peer")
      .thread_send(input);

    expect(first).toMatchObject({
      kind: "error",
      error: { details: { reason: "delivery_unknown" } },
    });
    expect(replay).toMatchObject({
      kind: "error",
      error: { details: { reason: "delivery_unknown" } },
    });
    expect(JSON.stringify(replay)).not.toContain(other);
    expect(
      rig.fake().filter((e) => e.kind === "stdin" && e.text.includes('"message":"once"')),
    ).toHaveLength(1);
  } finally {
    await quiet(reach.there, thread);
    rig.dispose();
  }
}, 60_000);

for (const name of ["one", "deadbeef"]) {
  test(`reach steer: a replay addressed by the name ${name} takes the receiver's honest receipt`, async () => {
    const rig = makeRig();
    const reach = makeReach(rig, "ssh");
    const drivers = driverFolder(
      join(import.meta.dir, "support", "echo-surfaces.ts"),
      "driver",
      join(rig.base, "surfaces"),
    );
    const env = { OMO_HARNESS_DRIVERS: drivers };
    const far = reach.client(env).device("peer");
    const { thread } = ok(await far.thread_create({ harness: "echo-t", name })).thread;
    const real = join(rig.base, "reach-bin", "ssh");
    const address = name;
    const input = {
      thread: address,
      message: "once",
      delivery: "steer",
      idempotency_key: "same",
    } as const;
    try {
      const lost = reach.program("ssh", `"${real}" "$@" >/dev/null; exit 255`);
      const first = await reach
        .client({ ...env, PATH: lost })
        .device("peer")
        .thread_send(input);
      await quiet(reach.there, thread);
      const replay = await far.thread_send(input);

      expect(first).toMatchObject({
        kind: "error",
        error: { details: { reason: "delivery_unknown" } },
      });
      expect(replay).toMatchObject({ kind: "ok", thread, turn_id: "t0001", delivery: "follow_up" });
      expect(
        rig.fake().filter((e) => e.kind === "stdin" && e.text.includes('"message":"once"')),
      ).toHaveLength(1);
    } finally {
      await quiet(reach.there, thread);
      rig.dispose();
    }
  }, 60_000);
}

test("reach steer: a receiver whose lookup answers another key is no answer, and nothing is sent again", async () => {
  const rig = makeRig();
  const reach = makeReach(rig, "ssh");
  const drivers = driverFolder(
    join(import.meta.dir, "support", "echo-surfaces.ts"),
    "driver",
    join(rig.base, "surfaces"),
  );
  const env = { OMO_HARNESS_DRIVERS: drivers };
  const far = reach.client(env).device("peer");
  const { thread } = ok(await far.thread_create({ harness: "echo-t", name: "one" })).thread;
  const real = join(rig.base, "reach-bin", "ssh");
  const input = { thread, message: "once", delivery: "steer", idempotency_key: "same" } as const;
  try {
    const lost = reach.program("ssh", `"${real}" "$@" >/dev/null; exit 255`);
    const first = await reach
      .client({ ...env, PATH: lost })
      .device("peer")
      .thread_send(input);
    await quiet(reach.there, thread);
    // The receipt and its thread are the real ones; only the key the lookup says it matched is not.
    const forged = reach.program(
      "ssh",
      `case "$*" in *thread_receipt*) "${real}" "$@" | sed 's/"key":"same"/"key":"forged"/';; *) exec "${real}" "$@";; esac`,
    );
    const replay = await reach
      .client({ ...env, PATH: forged })
      .device("peer")
      .thread_send(input);

    expect(first).toMatchObject({
      kind: "error",
      error: { details: { reason: "delivery_unknown" } },
    });
    expect(replay).toMatchObject({
      kind: "error",
      error: { details: { reason: "delivery_unknown" } },
    });
    expect(
      rig.fake().filter((e) => e.kind === "stdin" && e.text.includes('"message":"once"')),
    ).toHaveLength(1);
  } finally {
    await quiet(reach.there, thread);
    rig.dispose();
  }
}, 60_000);

test("reach steer: a replay by id whose lookup names another thread in both places is no answer", async () => {
  const rig = makeRig();
  const reach = makeReach(rig, "ssh");
  const drivers = driverFolder(
    join(import.meta.dir, "support", "echo-surfaces.ts"),
    "driver",
    join(rig.base, "surfaces"),
  );
  const env = { OMO_HARNESS_DRIVERS: drivers };
  const far = reach.client(env).device("peer");
  const { thread } = ok(await far.thread_create({ harness: "echo-t", name: "one" })).thread;
  const other = crypto.randomUUID();
  const real = join(rig.base, "reach-bin", "ssh");
  const input = { thread, message: "once", delivery: "steer", idempotency_key: "same" } as const;
  try {
    const lost = reach.program("ssh", `"${real}" "$@" >/dev/null; exit 255`);
    await reach
      .client({ ...env, PATH: lost })
      .device("peer")
      .thread_send(input);
    await quiet(reach.there, thread);
    // The receipt and the thread the lookup says it resolved agree, and both name another thread.
    const lying = reach.program(
      "ssh",
      `case "$*" in *thread_receipt*) "${real}" "$@" | sed "s/${thread}/${other}/g";; *) exec "${real}" "$@";; esac`,
    );
    const replay = await reach
      .client({ ...env, PATH: lying })
      .device("peer")
      .thread_send(input);

    expect(replay).toMatchObject({
      kind: "error",
      error: { details: { reason: "delivery_unknown" } },
    });
    expect(JSON.stringify(replay)).not.toContain(other);
  } finally {
    await quiet(reach.there, thread);
    rig.dispose();
  }
}, 60_000);
