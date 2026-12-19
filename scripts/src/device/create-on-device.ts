import { withCreateDispatch } from "./pointer-claims.ts";
import { reachOf } from "./machines.ts";
import { deviceLease } from "./caller-writers.ts";
import { withOperation } from "../core/receipts/operation.ts";
import type { CreateInput } from "../core/create/create-params.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import { now, type Json } from "../core/disk/files.ts";
import { cached, Refusal } from "../core/primitives/result.ts";
import { checkReachName } from "../core/thread-store/target.ts";
import { decodeAs, decodeSent, type DeviceCreated } from "./decode.ts";
import { refreshPointer } from "./pointers.ts";
import { recordAlias } from "../core/subagents/lineage.ts";
import { callerOrigin, nodeId, rooted } from "../core/thread-store/origin.ts";
import { recordedTransport } from "./reach.ts";
import { answered, linkTo } from "../link/link.ts";
import { refusedOrigin, withParent, type CallLimits } from "./remote.ts";
import { createFingerprint, createAnswer, ownPointer, type Draft } from "./create-pointer.ts";

export type DeviceThread = DeviceCreated & {
  readonly pointer: string;
  readonly idempotency_key: string;
};

// The pointer goes down before the call, so a create whose answer is lost on the way back is
// found by repeating it with the same idempotency key, which the pointer keeps.
export const createOnDevice = async (
  settings: Settings,
  input: CreateInput,
  device: string,
): Promise<DeviceThread> => {
  checkReachName(device);
  // One operation (operation.ts) over the caller's side, its draft pointer and any pointer the
  // key's create made: held from before the pointer is saved to the create's last write.
  return withOperation(settings, { caller: true }, () => createOwned(settings, input, device));
};
const createOwned = async (
  settings: Settings,
  input: CreateInput,
  device: string,
): Promise<DeviceThread> => {
  const key = input.idempotency_key ?? Bun.randomUUIDv7();
  const harness = input.harness ?? "";
  // The pointer and the creator's origin name this caller's transport, never the route the create
  // rides, so a caller with neither hc nor ssh still creates over a pipe (reach.ts).
  const via = recordedTransport(settings);
  // The create owns its pointer (caller-writers.ts) from before the pointer is saved to its last
  // write: no reader sees the device thread idle while its pointer or alias is unwritten.
  const draft: Draft = {
    id: Bun.randomUUIDv7(),
    kind: "reach",
    device,
    reach: via,
    harness,
    name: input.name ?? `${harness}-${key.slice(-8)}`,
    idempotency_key: key,
    state: "pending",
    last_seen: null,
    origin: input.origin ?? (await callerOrigin(settings, { via })),
    fingerprint: createFingerprint(input, { kind: "reach", harness, device }),
    ...(input.fork_from !== undefined && { fork: true }),
    ...(input.alias === undefined ? {} : { alias: input.alias }),
  };
  return withCreateDispatch(settings, draft, async () => {
    const owner = await ownPointer(settings, draft, input);
    const finish = async () => {
      const { pointer } = owner;
      const reached = () =>
        settings.createPlace
          ? (settings.createPlace.reachFor(pointer.device) ?? reachOf(settings.createPlace.machine))
          : device;
      // Kept in the pointer, so a retry under the key sends the same name and origin.
      const name = input.name ?? `${harness}-${key.slice(-8)}`;
      const origin = pointer.origin ?? input.origin ?? (await callerOrigin(settings, { via }));
      const params = await withParent(settings, {
        ...input,
        harness,
        name,
        idempotency_key: key,
        origin,
      });
      const there = async (op: string, json: Json, limits?: CallLimits) =>
        answered(await linkTo(settings, reached()).call(op, json, limits));
      // A device whose skill predates origins refuses the field; it gets the create without it.
      const create = () => {
        return there("thread_create", params).catch((error: unknown) => {
          if (!(error instanceof Refusal) || !refusedOrigin(error)) throw error;
          return there("thread_create", { ...params, origin: undefined });
        });
      };
      const lookup = async () => {
        const answer = await there(
          "thread_receipt",
          { op: "thread_create", ...(owner.confirmedId && { thread: owner.confirmedId }), params },
          { byId: true },
        );
        const created = decodeAs("created", device, answer);
        if (
          answer["key"] !== key ||
          (owner.confirmedId !== undefined && created.thread.thread !== owner.confirmedId)
        )
          throw new Refusal(
            "device_unavailable",
            "The receiver did not identify the thread of the original create.",
          );
        return created;
      };
      const answer =
        owner.confirmedId !== undefined
          ? await lookup()
          : await createAnswer(
              settings,
              owner,
              input.fork_from !== undefined,
              owner.lookupOnly ? lookup : async () => decodeAs("created", device, await create()),
            );
      const decoded = decodeAs("created", device, answer);
      // The first message's receipt is addressed as a send's is: by the device name this caller
      // reached, never the far host's own name, which this caller may not route to.
      const { prompt, ...rest } = decoded;
      const created: DeviceCreated = {
        ...rest,
        ...(prompt && { prompt: { ...prompt, address: decodeSent(device, prompt).address } }),
      };
      // Onto the record as it is now: a close that removed it while this create ran keeps it removed.
      // Its local writes after the answer are one of the device's critical sections.
      const persist = async () => {
        await refreshPointer(settings.stateDir, pointer, {
          thread: created.thread.thread,
          state: "open",
          last_seen: now(),
          ...(created.prompt?.turn_id === undefined ? {} : { first_turn: created.prompt.turn_id }),
        });
        const node = nodeId(device, created.thread.thread);
        await recordAlias(settings.stateDir, created.thread.thread, {
          node,
          origin: rooted(origin, node),
        });
      };
      return cached({ ...created, pointer: pointer.id, idempotency_key: key }, () =>
        deviceLease(settings, device, persist),
      );
    };
    return owner.pointer.id === draft.id
      ? finish()
      : withOperation(settings, { pointers: [owner.pointer.id] }, finish);
  });
};
