import { asText, type Json } from "../../core/disk/files.ts";
import type { HarnessEvent } from "../../driver-kit/contract.ts";
import type { Account } from "../../driver-kit/surface-contract.ts";
import { requireCapability, type Short } from "./account.ts";
import type { AcpVersion } from "./capabilities.ts";
import { SIGN_IN } from "./session.ts";

// The agent's sign-in state (plan 5.4 Auth): read through `auth/status` by harnesses({ account:
// true }), and told by the agent itself with `auth/status_update`. Nothing keeps the state, so
// harnesses() asks the agent each time; a sign-out the agent announces during a turn is said as a
// notice naming the way back.
/**
 * The agent's sign-in state through `auth/status`, asked only of an agent that advertises it. Only
 * the state is answered: the agent's account list (its display names) is not passed on.
 */
export const authStatus = async (agent: Short, version: AcpVersion): Promise<Account> => {
  requireCapability(agent, version, "account.status", "auth/status");
  return accountOf(await agent.call("auth/status", {}));
};

/** What an `auth/status` answer or `auth/status_update` says, as a harnesses() row's account. */
export const accountOf = (answer: Json): Account => {
  const state = asText(answer["state"]);
  if (state === "authenticated") return { signed_in: true };
  if (state === "not_required") return { signed_in: true, kind: "not_required" };
  if (state === "unauthenticated") return { signed_in: false };
  // A state the agent names that ACP does not is read as unknown, as the schema says.
  return { signed_in: false, detail: "the agent cannot tell its sign-in state" };
};

/** `auth/status_update`: the notice a sign-out becomes, or nothing for any other state. */
export const AUTH_STATUS_UPDATE = "auth/status_update";
export const authUpdate = (params: Json): HarnessEvent | undefined =>
  accountOf(params).signed_in
    ? undefined
    : { type: "notice", text: `the agent is signed out. ${SIGN_IN}` };
