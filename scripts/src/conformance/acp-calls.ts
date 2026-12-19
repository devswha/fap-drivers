import { parts } from "./acp-kit.ts";
import type { Check } from "./clause.ts";
import { account, status } from "./acp-calls-account.ts";
import { config, optionsPart } from "./acp-calls-config.ts";
import { entity } from "./acp-calls-entity.ts";
import { sessions } from "./acp-calls-sessions.ts";

export { forkPart, optionsPart } from "./acp-calls-config.ts";

// The wire clauses of the calls slice (plan section 5.7), one module per clause.

export const CALL_CLAUSES = ["A11-ACCOUNT", "A14-CONFIG", "A16-ENTITY", "A17-SESSIONS"] as const;
export type CallClauseId = (typeof CALL_CLAUSES)[number];

export const CALL_CHECKS: Readonly<Record<CallClauseId, Check>> = {
  "A11-ACCOUNT": parts(account, status),
  "A14-CONFIG": parts(config, optionsPart),
  "A16-ENTITY": entity,
  "A17-SESSIONS": sessions,
};
