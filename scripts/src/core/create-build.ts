import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { LoadedDriver } from "../driver/registry.ts";
import { onSurface } from "../driver/surfaces.ts";
import { buildHandover, type Parent } from "../handover/build.ts";
import { readCeilings, requirePresetCeiling } from "./access.ts";
import { resolveChecks } from "./check-spec.ts";
import { headed, type Prompt } from "./content.ts";
import { contextFile } from "./context.ts";
import { writeText } from "./publication.ts";
import type { Created } from "./create.ts";
import type { CreateInput } from "./create-params.ts";
import { plan, type Placed } from "./create-plan.ts";
import { forkInto, forkSource } from "./create-fork.ts";
import { chooseSurface, needsOf } from "./create-surface.ts";
import { threadSurface } from "./drivers.ts";
import { handedNames, type Settings } from "./env.ts";
import { now, writeJson } from "./files.ts";
import { fingerprint, type Call } from "./idempotency.ts";
import type { ThreadId } from "./ids.ts";
import { callerOrigin, machineId, nodeId, rooted } from "./origin.ts";
import { listSlots } from "./slots.ts";
import { cachedRefusal, persistenceWarning, Refusal } from "./result.ts";
import { deliver } from "./send.ts";
import { signed } from "./sender.ts";
import {
  loadRecords,
  readSession,
  saveRecord,
  saveSession,
  threadPath,
  type ThreadRecord,
} from "./store.ts";

// Two runners must never hold one of the agent's sessions: an open thread of the same harness
// that already holds it keeps it.
const refuseHeld = async (settings: Settings, harness: string, session: string) => {
  for (const other of await loadRecords(settings.stateDir)) {
    if (other.harness !== harness || other.closed_at !== undefined) continue;
    const held = await readSession(threadPath(settings.stateDir, other.thread));
    if (held?.id === session)
      throw new Refusal(
        "invalid_arguments",
        `Thread ${other.thread} already holds session ${session}.`,
        {
          next_action: "Send to that thread, or close it before adopting the session again.",
          details: { reason: "session_held", thread: other.thread, session },
        },
      );
  }
};
import { checkNames } from "./target.ts";
import { threadView } from "./views.ts";
import { threadPrompt } from "./system-prompt.ts";
import { serversOf } from "./mcp-servers.ts";

// Skills that start harness children themselves are never handed to one.
const OWN_SKILLS = ["omo-harness", "omo-agy"];

const parentOf = (settings: Settings, parent: CreateInput["parent"]): Parent | undefined => {
  if (parent === "none") return undefined;
  if (parent !== undefined && parent !== "auto") return parent;
  const thread = settings.env["PI_SESSION_ID"];
  const session_file = settings.env["PI_SESSION_FILE"];
  if (thread === undefined) return undefined;
  return { thread, ...(session_file === undefined ? {} : { session_file }) };
};

/** A first prompt, headed by the skills the thread is asked to activate first. */
export const firstPrompt = (
  prompt: Prompt,
  skills: readonly string[],
  sender: string | undefined,
): Prompt =>
  signed(
    sender,
    skills.length === 0
      ? prompt
      : headed(`Activate these skills first and follow them: ${skills.join(", ")}.`, prompt),
  );

type Made = LoadedDriver & Placed;

// The caller holds the thread as a writer (createThread) from before the record names it to its
// key's index entry (`finish`): no reader sees the new thread idle while either is unwritten.
export const build = async (
  settings: Settings,
  input: CreateInput,
  made: Made,
  thread: ThreadId,
  call: Call | undefined,
  finish: (created: Created) => Promise<Created>,
): Promise<Created> => {
  const { pin } = made;
  // Read once for the whole create, and judged before any surface is probed: a named preset or an
  // argument that could run above the host's ceiling is refused here; a default is kept under it.
  const ceilings = await readCeilings(settings);
  requirePresetCeiling(ceilings, {
    preset: input.permission_preset ?? ceilings.preset_ceiling,
    extra_args: input.extra_args,
    checks: input.checks,
    env: handedNames(settings),
  });
  const source = await forkSource(settings, input, made.driver);
  const wanted =
    input.surface ?? (source === undefined ? undefined : threadSurface(source, made.driver).id);
  const surface = await chooseSurface(settings, made.driver, {
    ...needsOf(input, wanted),
    ceiling: ceilings.preset_ceiling,
  });
  const driver = onSurface(made.driver, surface);
  const planned = await plan(settings, input, { driver, device: made.device }, ceilings);
  const name = input.name ?? `${driver.id}-${thread.slice(-8)}`;
  const alias = input.alias === undefined ? {} : { alias: input.alias };
  checkNames(await loadRecords(settings.stateDir), { name, ...alias });
  const dir = threadPath(settings.stateDir, thread);
  try {
    await mkdir(join(dir, "turns"), { recursive: true });
    {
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
        // A name the caller chose is one an agent that keeps titles is told, as a rename's is.
        ...(input.name === undefined ? {} : { renamed: true as const }),
        harness: driver.id,
        driver: pin,
        surface: surface.id,
        ...(surface.probe === undefined ? {} : { capabilities: surface.capabilities }),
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
        ...(made.device === undefined || made.device === device
          ? {}
          : { device_name: made.device }),
        ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
        ...(handed.handover_dir === undefined ? {} : { handover_dir: handed.handover_dir }),
        ...(parent === undefined ? {} : { parent_thread: parent.thread }),
        origin,
        ...(input.json_schema === undefined ? {} : { json_schema_path: schemaPath }),
        ...(input.writes === undefined ? {} : { writes: input.writes }),
        ...(input.checks === undefined ? {} : { checks: resolveChecks(input.checks, planned.cwd) }),
        ...(input.requests === undefined ? {} : { requests: input.requests }),
        ...(input.config === undefined ? {} : { config: input.config }),
        ...(input.session === undefined ? {} : { adopt: true as const }),
        ...(input.client === undefined ? {} : { client: input.client }),
        ...(serversOf(input).length === 0 ? {} : { mcp_servers: serversOf(input) }),
        ...(input.system_prompt === undefined
          ? {}
          : { system_prompt: threadPrompt(input.system_prompt) }),
        ...(call === undefined
          ? {}
          : { idempotency_key: call.key, idempotency_fingerprint: fingerprint(call) }),
      };
      // The copy exists before the record names the thread, so a retry that finds the record finds
      // a finished fork; a fork that fails leaves no record, and the folder is removed below.
      if (source !== undefined) {
        const copy = await forkInto(settings, source, driver, surface, record, call);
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
      } else {
        // An adopted session is the thread's from the start: its first runner loads it.
        if (input.session !== undefined) {
          await refuseHeld(settings, record.harness, input.session);
          await saveSession(dir, { id: input.session });
        }
        await saveRecord(settings.stateDir, record);
      }
      const receipt =
        planned.prompt === undefined
          ? undefined
          : await deliver(settings, record, driver, {
              ...firstPrompt(planned.prompt, input.skills ?? [], input.sender),
              model: planned.model,
            });
      return finish({
        thread: await threadView(settings.stateDir, record),
        ...(receipt === undefined ? {} : { prompt: receipt }),
        ...(handed.skipped.length === 0 ? {} : { skipped: handed.skipped }),
      });
    }
  } catch (error) {
    if ((await listSlots(dir)).length === 0) {
      const cleanup = () => rm(dir, { recursive: true, force: true });
      if (error instanceof Refusal) throw await cachedRefusal(error, cleanup);
      await cleanup();
    }
    throw error;
  }
};
