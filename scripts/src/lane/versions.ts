// The commit a spec describes (fap's schema/ops.json names it as
// `sisyphuslabs/omo-harness-skill@<sha> ...`) beside the commit a machine has installed (hello's
// skill_head). Either side may be abbreviated; they agree when one is a prefix of the other.

const COMMIT = /^[0-9a-f]{7,64}$/;

/** A bare commit id, or the one after `@` in a spec line; undefined when there is none. */
export const specCommit = (given: string | undefined): string | undefined => {
  if (given === undefined) return undefined;
  const lower = given.toLowerCase();
  const commit = lower.includes("@") ? /@([0-9a-f]{7,64})\b/.exec(lower)?.[1] : lower.trim();
  return commit !== undefined && COMMIT.test(commit) ? commit : undefined;
};

export type Versions = {
  readonly device: string;
  readonly installed: string;
  readonly spec_ref: string;
  readonly version_skew: boolean;
};

export const versionsOf = (
  device: string,
  installed: string | undefined,
  spec: string | undefined,
): Versions => {
  const spec_ref = specCommit(spec) ?? "unknown";
  // A machine that reports no commit id cannot be shown to run the spec's version: that is skew
  // too, whenever the spec's commit is known.
  const head = installed === undefined ? undefined : specCommit(installed);
  const skew =
    spec_ref !== "unknown" &&
    (head === undefined || (!head.startsWith(spec_ref) && !spec_ref.startsWith(head)));
  return { device, installed: head ?? "unknown", spec_ref, version_skew: skew };
};
