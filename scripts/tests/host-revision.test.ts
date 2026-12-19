import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { linkTo } from "../src/link/link.ts";
import { recordOf } from "../src/link/record.ts";
import { farSkill, skillAt } from "./support/old-skill.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// An `unsupported` refusal for an op the host lacks names the host's revision: from its hello, or,
// for a host from before the handshake, which reports none in a hello, from its fleet_local; null
// when that reports none either. The refusal from a hello's op list is link-record.test.ts's and
// clause L06's.

const REPOSITORY = join(import.meta.dir, "..", "..");

const unknownCall = (op: string): string =>
  JSON.stringify({
    kind: "error",
    error: { code: "invalid_arguments", message: `Unknown call "${op}".` },
  });

// A stand-in reach to a host from before the handshake that lacks the ops in `lacks`: it answers
// hello and each of them as such a skill does, noting each it is asked, and carries every other
// call (fleet_local among them, unless it is lacked, noted too) to the far home's skill, this
// checkout.
const olderHost = (rig: Rig, reach: Reach, lacks: readonly string[]) => {
  const log = join(rig.base, "older-host.log");
  const answers = ["hello", ...lacks].map(
    (op) => `  *" sh '${op}'") echo ${op} >>'${log}'; echo '${unknownCall(op)}'; exit 0 ;;`,
  );
  const PATH = reach.program(
    "ssh",
    [
      `real='${join(rig.base, "reach-bin", "ssh")}'`,
      'case "$*" in',
      ...answers,
      `  *" sh 'fleet_local'") echo fleet_local >>'${log}' ;;`,
      "esac",
      'exec "$real" "$@"',
    ].join("\n"),
  );
  const asked = (op: string): number =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line === op).length
      : 0;
  return { PATH, asked };
};

test("a host from before the handshake that lacks an op is refused with the revision its fleet_local reports", async () => {
  const rig = makeRig();
  const reach: Reach = makeReach(rig, "ssh");
  try {
    const head = (await Bun.$`git -C ${REPOSITORY} rev-parse --short HEAD`.quiet()).text().trim();
    const link = linkTo(
      reach.client({ PATH: olderHost(rig, reach, ["devices"]).PATH }).settings,
      "peer",
    );

    const answer = await link.call("devices", {});

    if (answer.kind !== "error") throw new Error("expected a refusal");
    expect(await recordOf(reach.client().settings.stateDir, "peer")).toMatchObject({
      legacy: true,
    });
    expect(answer.error).toMatchObject({
      code: "unsupported",
      details: { op: "devices", host_revision: head },
    });
    await link.close();
  } finally {
    rig.dispose();
  }
}, 30_000);

test("the revision a host from before the handshake reported is kept in its record, and a second op it lacks asks it no more", async () => {
  const rig = makeRig();
  const reach: Reach = makeReach(rig, "ssh");
  try {
    const head = (await Bun.$`git -C ${REPOSITORY} rev-parse --short HEAD`.quiet()).text().trim();
    const older = olderHost(rig, reach, ["devices", "harnesses"]);
    const link = linkTo(reach.client({ PATH: older.PATH }).settings, "peer");

    const answers = [await link.call("devices", {}), await link.call("harnesses", {})];

    expect({
      revisions: answers.map((answer) =>
        answer.kind === "error" ? answer.error.details?.["host_revision"] : answer.kind,
      ),
      asked: older.asked("fleet_local"),
      kept: (await recordOf(reach.client().settings.stateDir, "peer"))?.skill_head,
    }).toEqual({ revisions: [head, head], asked: 1, kept: head });
    await link.close();
  } finally {
    rig.dispose();
  }
}, 30_000);

test("a host from before the handshake that lacks fleet_local is asked it once, and its refusal names no revision", async () => {
  const rig = makeRig();
  const reach: Reach = makeReach(rig, "ssh");
  try {
    const older = olderHost(rig, reach, ["fleet_local"]);
    const link = linkTo(reach.client({ PATH: older.PATH }).settings, "peer");

    const answer = await link.call("fleet_local", {});

    if (answer.kind !== "error") throw new Error("expected a refusal");
    expect({ details: answer.error.details, asked: older.asked("fleet_local") }).toEqual({
      details: { op: "fleet_local", host_revision: null },
      asked: 1,
    });
    await link.close();
  } finally {
    rig.dispose();
  }
}, 30_000);

test("a legacy host's Unknown call answer becomes unsupported naming install(), and a null revision when it reports none", async () => {
  const rig = makeRig();
  const reach: Reach = makeReach(rig, "ssh");
  try {
    await unlink(farSkill(reach));
    await symlink(await skillAt("d01c0c8881cd", join(rig.base, "previous")), farSkill(reach));
    const link = linkTo(reach.client().settings, "peer");
    expect(await link.hello()).toEqual({ legacy: true });
    const record = await recordOf(reach.client().settings.stateDir, "peer");
    expect(record).toMatchObject({ legacy: true });
    expect(record?.ops).toBeUndefined();

    const answer = await link.call("devices", {});

    if (answer.kind !== "error") throw new Error("expected a refusal");
    expect(answer.error).toMatchObject({
      code: "unsupported",
      details: { op: "devices", host_revision: null },
    });
    expect(answer.error.next_action).toContain('device("peer").install()');
    await link.close();
  } finally {
    rig.dispose();
  }
}, 30_000);
