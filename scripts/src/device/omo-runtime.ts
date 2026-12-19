import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Env } from "../driver-kit/contract.ts";
import { childEnv } from "../core/env-secrets/env.ts";
import { isRecord } from "../core/disk/files.ts";
import type { ThreadTools, ToolCall } from "./tools-port.ts";
import { hostSetting } from "../core/primitives/host-names.ts";

// omo's own SDKs, loaded from the omo runtime this machine has: the thread SDK
// (plugin/runtime/thread-sdk, `createThreadSdk`), whose calls answer as the thread tools answer,
// and the omo SDK (plugin/runtime/omo-sdk, `createOmoSdk`), whose `devices.list` is the
// account's device roster. The fleet roster (roster.ts) and the omo driver both load them here.

/** Where omo is looked for, and what its SDKs are created with. */
export type OmoPlace = {
  /** The environment the SDKs are created with. */
  readonly env: Env;
  /** The environment omo's runtime is looked up in (it may name it outright). */
  readonly lookup: Env;
  readonly home: string;
  readonly cwd: string;
  /** The omo launcher as named: a path, or a name looked up on PATH. */
  readonly binary: string;
};

/** Keeps what asking costs time per file asked; `direct` asks every time. */
export type Keep = (
  key: string,
  path: string,
  ask: () => Promise<string | boolean | undefined>,
) => Promise<unknown>;

const direct: Keep = (_key, _path, ask) => ask();

const VERSION_TIMEOUT_MS = 30_000;

const versionOf = async (binary: string, env: Env): Promise<string> => {
  const child = Bun.spawn([binary, "--version"], {
    env: childEnv(env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: VERSION_TIMEOUT_MS,
  });
  const said = await new Response(child.stdout).text();
  await child.exited;
  return /^omo (\S+)/.exec(said.trim())?.[1] ?? "";
};

/**
 * omo's runtime folder (`plugin/runtime`): named outright, beside the omo SDK this process runs
 * in, beside an npm or bun install's bin/omo.js, or where a compiled omo unpacks it.
 */
export const runtimeOf = async (
  place: OmoPlace,
  keep: Keep = direct,
): Promise<string | undefined> => {
  const named = hostSetting(place.lookup, "FAP_DRIVERS_OMO_RUNTIME");
  if (named !== undefined) return named;
  const sdkRoot = place.lookup["OMO_SDK_ROOT"];
  if (sdkRoot !== undefined) return dirname(sdkRoot);
  const found = Bun.which(place.binary, { PATH: place.lookup["PATH"] ?? "" });
  if (found === null) return undefined;
  const real = realpathSync(found);
  const packaged = join(dirname(real), "..", "plugin", "runtime");
  if (existsSync(packaged)) return packaged;
  const unpacked = await keep("omo", real, async () => {
    const version = await versionOf(real, place.lookup);
    return version === ""
      ? ""
      : join(place.home, ".omo", "binary-runtime", version, "plugin", "runtime");
  });
  return typeof unpacked === "string" && unpacked !== "" ? unpacked : undefined;
};

export const threadSdkPath = (runtime: string): string => join(runtime, "thread-sdk", "sdk.js");
const omoSdkPath = (runtime: string): string => join(runtime, "omo-sdk", "sdk.js");

type Args = Readonly<Record<string, unknown>>;
export type ThreadSdk = { readonly port: ThreadTools; readonly dispose: () => Promise<void> };

const moduleAt = async (path: string): Promise<Readonly<Record<string, unknown>>> => {
  if (!existsSync(path)) return {};
  const loaded: unknown = await import(path);
  return isRecord(loaded) ? loaded : {};
};

const missingCall = (name: string) => ({
  kind: "error",
  error: {
    code: "unsupported",
    message: `The omo thread SDK has no ${name} call.`,
    details: { reason: `${name} call` },
  },
});

/** omo's thread SDK, handed over as a thread-tools port: it answers what the thread tools answer. */
export const loadThreadSdk = async (
  place: OmoPlace,
  runtime: string,
): Promise<ThreadSdk | undefined> => {
  const create = (await moduleAt(threadSdkPath(runtime)))["createThreadSdk"];
  if (typeof create !== "function") return undefined;
  const made: unknown = await create({
    agentDir: place.lookup["OMO_CODING_AGENT_DIR"] ?? join(place.home, ".omo", "agent"),
    cwd: place.cwd,
    uid: process.getuid?.() ?? 0,
    user: place.lookup["USER"] ?? "",
    env: place.env,
  });
  if (!isRecord(made)) return undefined;
  const sdk = made;
  const call =
    (name: string, shape: (args: Args) => Args = (args) => args): ToolCall =>
    async (args) => {
      const method = sdk[name];
      if (typeof method !== "function") return { details: { result: missingCall(name) } };
      const result: unknown = await method.call(sdk, shape(args));
      return { details: { result } };
    };
  const dispose = sdk["dispose"];
  return {
    port: {
      thread_create: call("create"),
      // The thread tools take `message` and `delivery`; the thread SDK takes `text` and `mode`.
      thread_send: call("send", ({ message, delivery, ...rest }) => ({
        ...rest,
        text: message,
        ...(delivery === undefined ? {} : { mode: delivery }),
      })),
      thread_read: call("read"),
      thread_interrupt: call("interrupt"),
      thread_close: call("close"),
      thread_list: call("list"),
      thread_rename: call("rename"),
      thread_set_model: call("set_model"),
      thread_set_reasoning: call("set_reasoning"),
      thread_messages: call("messages"),
    },
    dispose: async () => {
      if (typeof dispose === "function") await dispose.call(sdk);
    },
  };
};

export type OmoSdk = {
  /** The omo release the SDK ships with (its `SDK_VERSION`), when it names one. */
  readonly version: string | undefined;
  /** `devices.list`'s typed answer: `{ kind: "ok", value }` or `{ kind: "error", error }`. */
  readonly listDevices: () => Promise<unknown>;
  readonly close: () => void;
};

/** omo's own SDK, for the account's device roster. */
export const loadOmoSdk = async (place: OmoPlace, runtime: string): Promise<OmoSdk | undefined> => {
  const loaded = await moduleAt(omoSdkPath(runtime));
  const create = loaded["createOmoSdk"];
  if (typeof create !== "function") return undefined;
  const version = loaded["SDK_VERSION"];
  const made: unknown = create({ env: place.env, cwd: place.cwd });
  if (!isRecord(made) || !isRecord(made["devices"])) return undefined;
  const devices = made["devices"];
  const list = devices["list"];
  const close = made["close"];
  if (typeof list !== "function") return undefined;
  return {
    version: typeof version === "string" ? version : undefined,
    listDevices: async () => list.call(devices),
    close: () => {
      if (typeof close === "function") close.call(made);
    },
  };
};
