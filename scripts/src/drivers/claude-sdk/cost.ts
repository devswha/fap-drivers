import type { Frame } from "../../driver-kit/specs.ts";
import { asNumber, isRecord } from "../../core/disk/files.ts";

/** The process total of the last result read, or undefined when it is not known. */
export type CostMeter = { total: number | undefined };

const sinceLast = (frame: Frame): number | undefined => {
  const models = frame["model_usage_since_last_result"];
  if (!isRecord(models)) return undefined;
  return Object.values(models).reduce<number>(
    (sum, usage) => sum + ((isRecord(usage) ? asNumber(usage["costUSD"]) : undefined) ?? 0),
    0,
  );
};

// A result's `total_cost_usd` counts the whole Claude Code process, so on a conversation that
// serves several turns it would charge each turn for the ones before. A turn is charged what its
// own results added: `model_usage_since_last_result` when the result carries it, else the growth
// of the process total since the last result read. With neither known, the turn carries no cost.
export const turnCost = (meter: CostMeter) => {
  // Undefined once any result of the turn added an amount that is not known: a partial sum would
  // be reported as the whole turn's cost.
  let spent: number | undefined = 0;
  return (frame: Frame): Frame => {
    if (frame["type"] !== "result") return frame;
    const total = asNumber(frame["total_cost_usd"]);
    const known = meter.total;
    const added =
      sinceLast(frame) ?? (total === undefined || known === undefined ? undefined : total - known);
    meter.total = total;
    spent = spent === undefined || added === undefined ? undefined : spent + added;
    const { total_cost_usd: _total, ...rest } = frame;
    return spent === undefined ? rest : { ...rest, total_cost_usd: spent };
  };
};
