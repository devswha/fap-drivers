import { Refusal } from "../core/primitives/result.ts";
import type { Ledger } from "./ledger.ts";
import { ruleLine, ruleTag, type Rule } from "./rules.ts";

export type SendInput = {
  readonly to: string;
  readonly task: string;
  readonly attempt: number;
  readonly from: string;
  readonly reply: string;
  readonly message: string;
  readonly dry_run?: boolean;
};

export type SendDeps = {
  readonly rules: readonly Rule[];
  /** Hands the body to `to`; answers whether it arrived. */
  readonly deliver: (to: string, body: string) => Promise<boolean>;
  readonly ledger: Ledger;
  readonly now: () => number;
};

export type Sent =
  | { readonly dry_run: true; readonly body: string; readonly rules: readonly string[] }
  | { readonly dry_run: false; readonly delivered: boolean; readonly rules: readonly string[] };

export const addressLine = ({ to, task, attempt, from, reply }: SendInput): string =>
  `to=${to} task=${task} attempt=${attempt} from=${from} reply=${reply}`;

/** The address line first, then one `[id@version] text` line per standing rule, then the text. */
export const messageBody = (input: SendInput, rules: readonly Rule[]): string =>
  [addressLine(input), ...rules.map(ruleLine), "", input.message].join("\n");

// One word each, so a field cannot add a second key to the address line or a line of its own
// (a forged rule line under it).
const WORD = /^[^\s=]+$/;

const refuseHeader = (input: SendInput): void => {
  const words = (["to", "task", "from", "reply"] as const).filter((key) => !WORD.test(input[key]));
  const fields =
    Number.isInteger(input.attempt) && input.attempt >= 1 ? words : [...words, "attempt"];
  if (fields.length > 0)
    throw new Refusal(
      "invalid_arguments",
      `${fields.join(", ")}: each must be one word without = (attempt a whole number from 1).`,
      { details: { reason: "address_line", fields } },
    );
};

/** A dry run builds the body and stops there: nothing is delivered and nothing is recorded. */
export const laneSend = async (deps: SendDeps, input: SendInput): Promise<Sent> => {
  refuseHeader(input);
  const body = messageBody(input, deps.rules);
  const rules = deps.rules.map(ruleTag);
  if (input.dry_run === true) return { dry_run: true, body, rules };
  const delivered = await deps.deliver(input.to, body);
  await deps.ledger.append({
    op: "lane_send",
    at: deps.now(),
    to: input.to,
    task: input.task,
    attempt: input.attempt,
    rules,
    delivered,
  });
  return { dry_run: false, delivered, rules };
};
