import { requireCapability } from "../../driver-kit/capabilities.ts";
import type { Driver, SessionRef, Surface } from "../../driver-kit/contract.ts";
import { surfacesOf } from "../../driver-kit/surfaces.ts";
import type { CreateInput } from "./create-params.ts";
import { hookContext, threadSurface } from "../drivers/drivers.ts";
import { openingOf } from "../drivers/context.ts";
import { handedEnv, handedHost, type Settings } from "../env-secrets/env.ts";
import { hookOutcome } from "../calls/handed.ts";
import { checkSession } from "../redaction/publication.ts";
import { Refusal } from "../primitives/result.ts";
import { markForking, type Call } from "../receipts/idempotency.ts";
import type { ThreadRecord } from "../thread-store/store.ts";
import { locate } from "../thread-store/target.ts";

// A harness none of whose surfaces forks is refused before anything is looked up.
export const refuseFork = (driver: Driver): void => {
  const surfaces = surfacesOf(driver);
  if (surfaces.some((surface) => surface.capabilities.fork)) return;
  const [first] = surfaces;
  if (first === undefined) return;
  requireCapability(
    { id: driver.id, capabilities: first.capabilities },
    { kind: "feature", feature: "fork" },
  );
};

// A fork copies a thread of the same harness and runs on the surface that thread runs on,
// since only that surface can read the conversation it copies.
export const forkSource = async (
  settings: Settings,
  input: CreateInput,
  driver: Driver,
): Promise<ThreadRecord | undefined> => {
  if (input.fork_from === undefined) return undefined;
  const { record } = await locate(settings, input.fork_from, true);
  if (record.harness !== driver.id) {
    throw new Refusal(
      "invalid_arguments",
      `fork_from names a ${record.harness} thread; a fork runs on the harness it copies.`,
      { next_action: `Pass harness "${record.harness}".` },
    );
  }
  const source = threadSurface(record, driver).id;
  if (input.surface !== undefined && input.surface !== source) {
    throw new Refusal(
      "invalid_arguments",
      `fork_from names a thread on surface "${source}"; a fork runs on that surface.`,
      { next_action: "Leave surface out or pass the source's." },
    );
  }
  return record;
};

export const forkInto = async (
  settings: Settings,
  source: ThreadRecord,
  driver: Driver,
  surface: Surface,
  made: ThreadRecord,
  call?: Call,
) => {
  const copy = surface.fork;
  if (copy === undefined) throw new TypeError(`surface ${surface.id} claims fork without one`);
  // The copy is the new thread's session: it opens with the new thread's own servers, folders and
  // prompt, and inherits none of the source's (a fork that wants them names them again).
  const {
    mcp: _servers,
    system_prompt: _prompt,
    ...from
  } = await hookContext(settings, source, driver);
  const context = { ...from, ...openingOf(made, handedEnv(settings)) };
  if (call) await markForking(settings.stateDir, call);
  // The reference is copied field by field inside the boundary: one that throws when read is the
  // hook's failure, never the caller's.
  const outcome = await hookOutcome(
    settings,
    () => copy(context, handedHost(settings)),
    (ref): SessionRef => {
      const id: unknown = ref.id;
      const file: unknown = ref.file;
      const atLaunch: unknown = ref.fork;
      if (typeof id !== "string") throw new TypeError("a fork reference without an id");
      return {
        id,
        ...(typeof file === "string" ? { file } : {}),
        ...(atLaunch === true ? { fork: true } : {}),
      };
    },
  );
  if (!outcome.ok) {
    // Read and masked before it is wrapped: one that could not be read is answered as it is.
    if (outcome.kind === "rejection") throw outcome.error;
    throw new Refusal(
      "idempotency_conflict",
      `The fork was requested but not confirmed: ${outcome.error.message}`,
      {
        details: { reason: "fork_indeterminate" },
      },
    );
  }
  const ref = outcome.value;
  // A copy named after a handed value is refused by name here, before the create stores
  // anything: a store that refused it later would only be a warning.
  checkSession(ref);
  return ref;
};
