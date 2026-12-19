import type { Ledger } from "./ledger.ts";

const DAY_MS = 86_400_000;

export type Adherence = {
  readonly since: string;
  readonly calls: number;
  readonly with_rules: number;
  readonly delivered: number;
  /** How many calls carried each `id@version`. */
  readonly rules: Readonly<Record<string, number>>;
};

/** Counted from the ledger `lane_send` appends to, over the last `since_days` days. */
export const laneReport = async (
  deps: { readonly ledger: Ledger; readonly now: () => number },
  { since_days }: { readonly since_days: number },
): Promise<Adherence> => {
  const from = deps.now() - since_days * DAY_MS;
  const rows = await deps.ledger.since(from);
  const rules: Record<string, number> = {};
  for (const tag of rows.flatMap((row) => row.rules)) rules[tag] = (rules[tag] ?? 0) + 1;
  return {
    since: new Date(from).toISOString(),
    calls: rows.length,
    with_rules: rows.filter((row) => row.rules.length > 0).length,
    delivered: rows.filter((row) => row.delivered).length,
    rules,
  };
};
