import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { LoadedDriver } from "../driver/registry.ts";
import { onSurface } from "../driver/surfaces.ts";
import { buildHandover, type Parent } from "../handover/build.ts";
import type { Skipped } from "../handover/skills.ts";
import { createOnDevice, type DeviceThread } from "../device/threads.ts";
import { createWithTools } from "../device/tools-create.ts";
import type { ToolsCreated } from "../device/tools-port.ts";
import { contextFile } from "./context.ts";
import { writeText } from "./publication.ts";
import { builtUnder, createCall, originalCreate, rememberCreated } from "./create-key.ts";
import type { CreateInput } from "./create-params.ts";
import { plan, routeDevice, type Placed } from "./create-plan.ts";
import { forkInto, forkSource, refuseFork } from "./create-fork.ts";
import { chooseSurface, needsOf } from "./create-surface.ts";
import { findDriver, knownDriver, threadSurface } from "./drivers.ts";
import { handedNames, type Settings } from "./env.ts";
import { now, writeJson } from "./files.ts";
import { checkDriver, isHookRejection, relayRefusal } from "./handed.ts";
import {
  claimKey,
  fingerprint,
  forkAsked,
  forkIndeterminate,
  markIndeterminate,
  rememberRefusal,
  releaseKey,
  type Call,
} from "./idempotency.ts";
import { ThreadId } from "./ids.ts";
import { callerOrigin, machineId, nodeId, rooted } from "./origin.ts";
import { listSlots } from "./slots.ts";
import { cachedRefusal, persistenceWarning, Refusal } from "./result.ts";
import { deliver, type Receipt } from "./send.ts";
import { loadRecords, saveRecord, saveSession, threadPath, type ThreadRecord } from "./store.ts";
import { checkNames } from "./target.ts";
import { threadView, type ThreadView } from "./views.ts";

// Skills that start harness children themselves are never handed to one.
const OWN_SKILLS = ["omo-harness", "omo-agy"];

export type Created = {
  readonly thread: ThreadView;
  readonly prompt?: Receipt;
  readonly skipped?: readonly Skipped[];
};

const parentOf = (settings: Settings, parent: CreateInput["parent"]): Parent | undefined => {
  if (parent === "none") return undefined;
  if (parent !== undefined && parent !== "auto") return parent;
  const thread = settings.env["PI_SESSION_ID"];
  const session_file = settings.env["PI_SESSION_FILE"];
  if (thread === undefined) return undefined;
  return { thread, ...(session_file === undefined ? {} : { session_file }) };
};

const firstMessage = (prompt: string, skills: readonly string[]): string =>
  skills.length === 0
    ? prompt
    : `Activate these skills first and follow them: ${skills.join(", ")}.\n\n${prompt}`;

type Made = LoadedDriver & Placed;

const build = async (
  settings: Settings,
  input: CreateInput,
  made: Made,
  call: Call | undefined,
): Promise<Created> => {
  const { pin } = made;
  const source = await forkSource(settings, input, made.driver);
  const wanted =
    input.surface ?? (source === undefined ? undefined : threadSurface(source, made.driver).id);
  const surface = await chooseSurface(settings, made.driver, needsOf(input, wanted));
  const driver = onSurface(made.driver, surface);
  const planned = await plan(settings, input, { driver, device: made.device });
  const thread = ThreadId(Bun.randomUUIDv7());
  const name = input.name ?? `${driver.id}-${thread.slice(-8)}`;
  const alias = input.alias === undefined ? {} : { alias: input.alias };
  checkNames(await loadRecords(settings.stateDir), { name, ...alias });
  const dir = threadPath(settings.stateDir, thread);
  await mkdir(join(dir, "turns"), { recursive: true });
  try {
    const parent = parentOf(settings, input.parent);
    const handed = await buildHandover({
      mode: driver.capabilities.handover,
      thread_dir: dir,
      cwd: planned.cwd,
      home: settings.home,
      skill_roots: settings.skillRoots,
      memory_root: settings.memoryRoot,
      own_skill_names: OWN_SKILLS,
      ...(input.memory === undefined ? {} : { memory: input.memory }),
      ...(input.handover === undefined ? {} : { handover: input.handover }),
      ...(parent === undefined ? {} : { parent }),
    });
    const names = new Set(handed.skills.map((skill) => skill.name));
    const unknown = (input.skills ?? []).filter((skill) => !names.has(skill));
    if (driver.capabilities.handover !== "native" && unknown.length > 0) {
      throw new Refusal(
        "invalid_arguments",
        `skills names ${unknown.join(", ")}: not handed over.`,
        {
          details: { handed_over: [...names] },
        },
      );
    }
    if (handed.context !== undefined) {
      await writeText(contextFile(dir), handed.context);
    }
    const schemaPath = join(dir, "schema.json");
    if (input.json_schema !== undefined) {
      await writeJson(schemaPath, input.json_schema);
    }
    const at = now();
    const { binary, device } = planned;
    const by =
      input.origin ??
      (await callerOrigin(settings, { via: device === undefined ? "local" : "relay" }));
    const origin = rooted(by, nodeId(machineId(settings.env), thread));
    const record: ThreadRecord = {
      thread,
      name,
      ...alias,
      harness: driver.id,
      driver: pin,
      surface: surface.id,
      cwd: planned.cwd,
      workspace: settings.workspace,
      model: planned.model,
      permission_preset: planned.preset,
      add_dirs: planned.add_dirs,
      extra_args: input.extra_args ?? [],
      handed_skills: handed.skills.length,
      memory_dirs: handed.memory_dirs,
      created_at: at,
      updated_at: at,
      ...(binary === undefined ? {} : { binary }),
      ...(device === undefined ? {} : { device }),
      ...(made.device === undefined || made.device === device ? {} : { device_name: made.device }),
      ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
      ...(handed.handover_dir === undefined ? {} : { handover_dir: handed.handover_dir }),
      ...(parent === undefined ? {} : { parent_thread: parent.thread }),
      origin,
      ...(input.json_schema === undefined ? {} : { json_schema_path: schemaPath }),
      ...(call === undefined
        ? {}
        : { idempotency_key: call.key, idempotency_fingerprint: fingerprint(call) }),
    };
    // The copy exists before the record names the thread, so a retry that finds the record finds
    // a finished fork; a fork that fails leaves no record, and the folder is removed below.
    if (source !== undefined) {
      const copy = await forkInto(settings, source, driver, surface, call);
      const warning = await persistenceWarning(async () => {
        await saveSession(dir, copy);
        await saveRecord(settings.stateDir, record);
      });
      if (warning)
        throw new Refusal(
          "device_unavailable",
          "The harness made the copy, but its local thread could not be saved.",
          {
            details: { reason: "fork_indeterminate", partial: true, copy: copy.id, warning },
          },
        );
    } else await saveRecord(settings.stateDir, record);
    const receipt =
      planned.prompt === undefined
        ? undefined
        : await deliver(settings, record, driver, {
            message: firstMessage(planned.prompt, input.skills ?? []),
            model: planned.model,
          });
    return {
      thread: await threadView(settings.stateDir, record),
      ...(receipt === undefined ? {} : { prompt: receipt }),
      ...(handed.skipped.length === 0 ? {} : { skipped: handed.skipped }),
    };
  } catch (error) {
    if ((await listSlots(dir)).length === 0) {
      const cleanup = () => rm(dir, { recursive: true, force: true });
      if (error instanceof Refusal) throw await cachedRefusal(error, cleanup);
      await cleanup();
    }
    throw error;
  }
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
    return createWithTools(settings, settings.tools, input, device);
  }
  const known = await knownDriver(settings, input.harness);
  if (known === undefined && device !== undefined) return createOnDevice(settings, input, device);
  const loaded = known ?? (await findDriver(settings, input.harness));
  if (input.fork_from !== undefined) refuseFork(loaded.driver);
  const route = routeDevice(loaded.driver, device);
  if (route.kind === "device") return createOnDevice(settings, input, route.device);
  // A device create is checked on the device, which knows its own paths.
  checkDriver(settings, loaded.driver);
  const call = createCall(input, route.device);
  const claim = call === undefined ? undefined : await claimKey(settings.stateDir, call);
  if (claim?.kind === "made") return originalCreate(settings, claim.made, loaded.driver);
  try {
    const message =
      input.prompt === undefined ? undefined : firstMessage(input.prompt, input.skills ?? []);
    // builtUnder checks the handed values before it publishes anything.
    const repaired = call === undefined ? undefined : await builtUnder(settings, call, message);
    if (repaired !== undefined) return repaired;
    if (call !== undefined && claim?.kind === "mine" && claim.forking === true) {
      throw forkIndeterminate(call);
    }
    // The driver check ran before anything was made; a first turn published after it is the
    // runner's to refuse, and the receipt names the thread and turn that hold the answer.
    const created = await build(settings, input, { ...loaded, device: route.device }, call);
    return call === undefined ? created : await rememberCreated(settings, call, created);
  } catch (error) {
    // A refused create made nothing, so the key goes back for a retry to use; a fork that was
    // asked for may have made its copy, so its key stays marked and a retry cannot copy again.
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
  }
};
