import { findSurface, onSurface } from "../../driver-kit/surfaces.ts";
import { relayTarget } from "../../device/machines.ts";
import { mkdir } from "node:fs/promises";
import type { Skipped } from "../../handover/skills.ts";
import { createOnDevice, type DeviceThread } from "../../device/create-on-device.ts";
import { createWithTools } from "../../device/tools-create.ts";
import type { ToolsCreated } from "../../device/tools-port.ts";
import {
  createCall,
  findBuilt,
  finishBuilt,
  originalCreate,
  rememberCreated,
} from "./create-key.ts";
import { promptOf } from "../content/content.ts";
import { build, firstPrompt } from "./create-build.ts";
import type { CreateInput } from "./create-params.ts";
import { routeDevice } from "./create-plan.ts";
import { refuseFork } from "./create-fork.ts";
import { requireSender } from "../content/sender.ts";
import { findDriver, knownDriver } from "../drivers/drivers.ts";
import { handedNames, type Settings } from "../env-secrets/env.ts";
import { checkDriver, isHookRejection, relayRefusal } from "../calls/handed.ts";
import {
  claimKey,
  forkAsked,
  forkIndeterminate,
  markIndeterminate,
  rememberRefusal,
  releaseKey,
} from "../receipts/idempotency.ts";
import { ThreadId } from "../primitives/ids.ts";
import { cachedRefusal, Refusal } from "../primitives/result.ts";
import type { Receipt } from "../calls/send.ts";
import { withOperation } from "../receipts/operation.ts";
import { threadPath } from "../thread-store/store.ts";
import type { ThreadView } from "../views/views.ts";
import { admitWrites } from "./writes.ts";

// Checks run where the thread's runner runs, beside its folder. A thread run by the caller's
// thread tools has no runner of ours, and a relay thread's runner is not on the machine whose files
// its checks would read: both are refused before anything is made.
const refuseChecks = (input: CreateInput, where: string): void => {
  if (input.checks === undefined) return;
  throw new Refusal("unsupported", `A thread ${where} runs no checks.`, {
    next_action: "Leave checks out and run the verify commands yourself.",
    details: { reason: "checks_unsupported" },
  });
};

export type Created = {
  readonly thread: ThreadView;
  readonly prompt?: Receipt;
  readonly skipped?: readonly Skipped[];
};

/**
 * Creates a thread for `device` (this machine when it is left out). A `relay` harness is run
 * here and told the device; any other harness is a process on that machine, which also decides
 * whether it has that harness: its registry can hold drivers this one lacks.
 */
export const createThread = async (
  settings: Settings,
  input: CreateInput,
  device?: string,
): Promise<Created | DeviceThread | ToolsCreated> => {
  const remote = (where: string) =>
    new Refusal("unsupported", `MCP servers are not taken by a thread ${where}.`, {
      next_action:
        "Call thread_create on the machine that runs the thread (its own client), or leave mcp_servers out.",
      details: { reason: "mcp_unsupported", field: "mcp_servers" },
    });
  const servers = (input.mcp_servers ?? []).length > 0;
  // With the caller's thread tools an omo thread is theirs to create, on any device.
  if (settings.tools !== undefined && input.harness === "omo") {
    // The caller's thread tools run the thread; there is no process surface to force.
    if (input.surface !== undefined) {
      throw new Refusal("unsupported", "An omo thread made through thread tools has no surfaces.", {
        next_action: "Leave surface out, or connect without tools.",
        details: { reason: "surface_unsupported", surface: input.surface },
      });
    }
    // The tools start the thread in the caller's own process, which this SDK hands nothing.
    const handed = handedNames(settings);
    if (handed.length > 0) throw relayRefusal(handed);
    refuseChecks(input, "made through thread tools");
    if (servers) throw remote("made through thread tools");
    return createWithTools(
      settings,
      settings.tools,
      input,
      device !== undefined && settings.createPlace?.machine.relay.length
        ? relayTarget(settings.createPlace.machine)
        : device,
    );
  }
  const known = await knownDriver(settings, input.harness);
  if (known === undefined && device !== undefined) {
    // Their secrets are handed values of this machine, which a create elsewhere never carries.
    if (servers) throw remote("on another machine");
    return createOnDevice(settings, input, device);
  }
  const loaded = known ?? (await findDriver(settings, input.harness));
  if (input.fork_from !== undefined) refuseFork(loaded.driver);
  requireSender(loaded.driver, input.sender, "create");
  const machine = settings.createPlace?.machine;
  const route = routeDevice(
    loaded.driver,
    device !== undefined &&
      machine &&
      loaded.driver.capabilities.placement === "relay" &&
      machine.relay.length
      ? relayTarget(machine)
      : device,
  );
  if (route.kind === "device") {
    if (servers) throw remote("on another machine");
    return createOnDevice(settings, input, route.device);
  }
  if (route.device !== undefined) refuseChecks(input, "on a relay harness");
  // A device create is checked on the device, which knows its own paths.
  const explicit =
    input.surface === undefined ? undefined : findSurface(loaded.driver, input.surface);
  checkDriver(
    settings,
    explicit?.capabilities.interactive_terminal
      ? onSurface(loaded.driver, explicit)
      : loaded.driver,
  );
  const call = createCall(input, route.device);
  const asked = promptOf("prompt", input.prompt, input.content, input.attachments);
  await mkdir(settings.stateDir, { recursive: true });
  // One operation (operation.ts) covers the key's claim, the build and the index entry or the
  // withdrawal; the thread joins it once it is known (a new one, or the one the key built).
  return withOperation(settings, { keys: [call] }, async () => {
    const claim = call === undefined ? undefined : await claimKey(settings.stateDir, call);
    if (claim?.kind === "made") return originalCreate(settings, claim.made, loaded.driver);
    // A refused create made nothing, so the key goes back for a retry to use; a fork that was
    // asked for may have made its copy, so its key stays marked and a retry cannot copy again.
    // Run inside the thread's writer scope, so the withdrawal is never written after an idle.
    const failed = async (error: unknown): Promise<never> => {
      if (call !== undefined) {
        if (await forkAsked(settings.stateDir, call)) {
          // The fork may have made its copy, so its key stays marked whatever the caller is told; a
          // hook failure that could not be read is told as the fixed error it became.
          if (isHookRejection(error)) {
            await markIndeterminate(settings.stateDir, call);
            throw error;
          }
          const refusal =
            error instanceof Refusal && error.body.details?.["reason"] === "fork_indeterminate"
              ? error
              : forkIndeterminate(call);
          throw await cachedRefusal(refusal, () =>
            refusal.body.details?.["partial"] === true
              ? rememberRefusal(settings.stateDir, call, refusal)
              : markIndeterminate(settings.stateDir, call),
          );
        } else await releaseKey(settings.stateDir, call);
      }
      throw error;
    };
    const prior = call === undefined ? undefined : await findBuilt(settings, call).catch(failed);
    const thread = prior?.thread ?? ThreadId(Bun.randomUUIDv7());
    const dir = threadPath(settings.stateDir, thread);
    return withOperation(settings, { thread: { dir } }, async () => {
      try {
        if (prior && call)
          return await finishBuilt(
            settings,
            call,
            asked === undefined ? undefined : firstPrompt(asked, prior, input.sender),
            prior,
          );
        if (call && claim?.kind === "mine" && claim.forking === true) throw forkIndeterminate(call);
        // The record naming its writes is saved inside the admission, so no rival passes it.
        return await admitWrites(settings.stateDir, input.writes, () =>
          build(settings, input, { ...loaded, device: route.device }, thread, call, (created) =>
            call === undefined
              ? Promise.resolve(created)
              : rememberCreated(settings, call, created),
          ),
        );
      } catch (error) {
        return failed(error);
      }
    });
  });
};
