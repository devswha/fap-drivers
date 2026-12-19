import { ERROR_CODES } from "../core/primitives/result.ts";
import { op_list } from "./index.ts";

// FAP's schema/ops.json: every public op of the registry, less the ops named here. The list is the
// whole exclusion, by exact name. fap-ops.json is the committed list of names FAP publishes, written
// by the same tool, so the suite here fails when a public op is on neither list (tests/ops-schema).

/** Public ops the reference host offers outside FAP (lane coordination, sisyphuslabs/omo-harness-skill#193 and sisyphuslabs/omo-harness-skill#212; settled host-specific in fap#9). */
export const NOT_IN_FAP: readonly string[] = [
  "lane_send",
  "lane_accept",
  "lane_report",
  "lane_keep",
  "lane_clean",
  "lane_env_check",
  "lane_versions",
  "writes_handoff",
];

const publicOps = () => op_list().filter((op) => !op.internal);

export const opsSchema = () => {
  const ops = publicOps();
  const stale = NOT_IN_FAP.filter((name) => !ops.some((op) => op.name === name));
  if (stale.length > 0) throw new Error(`NOT_IN_FAP names no public op: ${stale.join(", ")}`);
  return {
    $comment:
      "Generated from sisyphuslabs/fap-drivers scripts/src/ops by scripts/tools/render-ops-schema.ts",
    version: 1,
    /** Every `error.code` a result carries; a caller reads a code off this list as FAP's. */
    errors: ERROR_CODES,
    ops: ops
      .filter((op) => !NOT_IN_FAP.includes(op.name))
      .map(({ name, access, retry, internal, carries, description, input }) => ({
        name,
        access,
        retry,
        internal,
        carries,
        description,
        input: input.json,
      })),
  };
};

/** The names FAP publishes, as src/ops/fap-ops.json holds them. */
export const fapOpNames = (): readonly string[] => opsSchema().ops.map((op) => op.name);
