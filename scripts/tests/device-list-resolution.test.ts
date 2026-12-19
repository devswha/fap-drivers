import { expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { connect, type Result } from "../sdk.ts";
import { savePointer } from "../src/device/pointers.ts";
import type { Listing } from "../src/device/threads.ts";
import { ok, quietAll, testEnv } from "./support/client.ts";
import { withoutLinkServe } from "./support/old-skill.ts";
import { makeReach } from "./support/reach.ts";
import { relayList } from "./support/relay-list.ts";
import { makeRig } from "./support/rig.ts";

// thread_list over device threads whose machines are not all resolvable or reachable
// (device/threads.ts): each machine is resolved on its own, over the lists read once for the whole
// list, and each one's list call is its own, so one device leaves only its own rows stale.

// An open pointer to a thread on `device`, as a create there leaves it.
const pointerTo = (device: string, name: string) => ({
  id: Bun.randomUUIDv7(),
  kind: "reach" as const,
  reach: "ssh" as const,
  device,
  harness: "echo",
  name,
  thread: Bun.randomUUIDv7(),
  idempotency_key: device,
  state: "open" as const,
  last_seen: null,
});

const rowsOf = (listed: Result<Listing>) =>
  listed.kind === "ok"
    ? listed.threads
        .map((row) => ({
          name: row.name,
          ...("stale" in row && row.stale ? { stale: true } : {}),
        }))
        .sort((a, b) => a.name.localeCompare(b.name))
    : { code: listed.error.code, reason: listed.error.details?.["reason"] };

test("a device that cannot be resolved leaves its rows stale, and the rest of the list stands", async () => {
  const rig = makeRig();
  const reach = makeReach(rig, "ssh");
  try {
    const relay = relayList(reach, join(rig.base, "relay"));
    // A machine enrolled again whose old entry is still listed, and a relay device whose host the
    // reach cannot connect to.
    relay.near([
      { id: "00000000000040008000000000000011", name: "twin-box", online: false },
      { id: "00000000000040008000000000000012", name: "twin-box", online: true },
      { id: "00000000000040008000000000000013", name: "lost-box", online: true },
    ]);
    const stand = join(rig.base, "reach-bin", "ssh");
    reach.program(
      "ssh",
      `case " $* " in *" lost-box "*) echo 'ssh: connect to host lost-box port 22: Connection timed out' >&2; exit 255 ;; esac\nexec '${stand}' "$@"`,
    );
    const client = reach.client({ PATH: `${join(rig.base, "ssh-bin")}:${relay.PATH}` });
    ok(await client.thread_create({ harness: "echo", name: "own" }));
    ok(await client.device("far-box").thread_create({ harness: "echo", name: "afar" }));
    for (const device of ["twin-box", "lost-box"])
      await savePointer(client.settings.stateDir, pointerTo(device, device.replace("-box", "")));
    const before = relay.reads("near");

    const listed = await client.thread_list({});

    expect({ reads: relay.reads("near") - before, rows: rowsOf(listed) }).toEqual({
      reads: 1,
      rows: [
        { name: "afar" },
        { name: "lost", stale: true },
        { name: "own" },
        { name: "twin", stale: true },
      ],
    });
  } finally {
    await quietAll(reach.there);
    rig.dispose();
  }
});

test("a device whose route refuses the list leaves its rows stale beside this machine's threads", async () => {
  const rig = makeRig();
  const reach = makeReach(rig, "ssh");
  try {
    // The pipe is required and the skill there has no `link serve`: unsupported, link_serve_missing.
    withoutLinkServe(reach);
    const client = reach.client({ OMO_HARNESS_LINK: "pipe" });
    ok(await client.thread_create({ harness: "echo", name: "own" }));
    await savePointer(client.settings.stateDir, pointerTo("far-box", "afar"));

    const listed = await client.thread_list({});

    expect(rowsOf(listed)).toEqual([{ name: "afar", stale: true }, { name: "own" }]);
  } finally {
    rig.dispose();
  }
});

test("a client with no route to a device lists its rows stale: the command line's, after a create over a passed pipe", async () => {
  const rig = makeRig();
  try {
    // Neither hc nor ssh, and no transport named: what a client without the passed pipe has.
    const bare = join(rig.base, "bare-bin");
    mkdirSync(bare);
    symlinkSync(process.execPath, join(bare, "bun"));
    const env = { ...testEnv(rig), OMO_HARNESS_TRANSPORT: "" };
    const here = connect({ env, home: rig.base });
    ok(await here.thread_create({ harness: "echo", name: "own" }));
    // A create over a passed pipe records the transport an older skill reads: ssh (device/reach.ts).
    await savePointer(here.settings.stateDir, pointerTo("box", "afar"));
    const plain = connect({ env: { ...env, PATH: bare }, home: rig.base });

    const listed = await plain.thread_list({});

    expect(rowsOf(listed)).toEqual([{ name: "afar", stale: true }, { name: "own" }]);
  } finally {
    rig.dispose();
  }
});
