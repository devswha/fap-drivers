import type { Settings } from "../core/env-secrets/env.ts";
import { asText, isRecord, type Json } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";
import { accountDevices } from "./account-devices.ts";
import {
  loadOmoSdk,
  loadThreadSdk,
  runtimeOf,
  type OmoPlace,
  type OmoSdk,
  type ThreadSdk,
} from "./omo-runtime.ts";
import { capture, LOCAL } from "./reach.ts";
import { extractPayload, refusalFromTool } from "./tools-answer.ts";

/** A machine the account relay knows: an `omo` thread can run there with nothing installed. */
export type RelayDevice = {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
  readonly platform?: string;
};

export type Relay = { readonly rows: readonly (RelayDevice & { readonly self: boolean })[] };

// The account relay is reached through omo's SDKs, and through the omo CLI (the caller's
// `bins.omo`, else `omo` on PATH) only where that omo ships no SDK.
const RELAY_CLI = "omo";

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

const relayRow = (row: unknown) => {
  if (!isRecord(row)) return [];
  const id = asText(row["id"]);
  const name = asText(row["name"]);
  if (id === undefined || name === undefined) return [];
  const platform = asText(row["platform"]);
  return [
    {
      id,
      name,
      online: row["online"] === true,
      self: row["self"] === true,
      ...(platform === undefined ? {} : { platform }),
    },
  ];
};

// One relay CLI command's JSON answer, or why there is none: a failing relay is reported, not thrown.
const askRelay = async (
  settings: Settings,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<{ readonly json: unknown } | string> => {
  const cli = settings.bins[RELAY_CLI] ?? RELAY_CLI;
  const output = await reported(capture(settings, [cli, ...args], undefined, signal));
  if (typeof output === "string") return output;
  const json = output.exit_code === 0 ? parseJson(output.stdout) : undefined;
  if (json !== undefined) return { json };
  const said = `${output.stdout}${output.stderr}`.trim().slice(-300);
  return `omo ${args.slice(0, 2).join(" ")} answered: ${said}`;
};

// The omo SDKs this machine's omo ships (5.1.83 and later): loaded per read, closed after it.
const withSdks = async <T>(
  settings: Settings,
  read: (omo: OmoSdk, threads: ThreadSdk) => Promise<T>,
): Promise<T | undefined> => {
  const place: OmoPlace = {
    env: settings.env,
    lookup: settings.env,
    home: settings.home,
    cwd: settings.workspace,
    binary: settings.bins[RELAY_CLI] ?? RELAY_CLI,
  };
  const runtime = await runtimeOf(place);
  const omo = runtime === undefined ? undefined : await loadOmoSdk(place, runtime);
  const threads = runtime === undefined ? undefined : await loadThreadSdk(place, runtime);
  try {
    return omo === undefined || threads === undefined ? undefined : await read(omo, threads);
  } finally {
    omo?.close();
    await threads?.dispose();
  }
};

const cut = (signal: AbortSignal | undefined): Promise<string> =>
  new Promise((resolve) => {
    signal?.addEventListener("abort", () => resolve("The relay did not answer in time."), {
      once: true,
    });
  });

const reported = <T>(read: Promise<T>): Promise<T | string> =>
  read.catch((error: unknown) => {
    if (error instanceof Refusal) return error.message;
    throw error;
  });

/**
 * The relay's devices, or why they could not be read: the omo SDK's `devices.list`, with each
 * device's presence from the thread SDK (account-devices.ts). An omo without the SDKs (before
 * 5.1.83) is asked with the CLI verb they stand for, `omo remote devices`.
 */
export const relayRoster = async (
  settings: Settings,
  signal?: AbortSignal,
): Promise<Relay | string> => {
  const read = withSdks(settings, async (omo, threads) => ({
    rows: await accountDevices(omo, threads.port),
  }));
  const answer = await Promise.race([reported(read), cut(signal)]);
  if (answer !== undefined) return answer;
  const said = await askRelay(settings, ["remote", "devices", "--json"], signal);
  if (typeof said === "string") return said;
  if (!Array.isArray(said.json)) return `omo remote devices answered: not a list of devices`;
  return { rows: said.json.flatMap(relayRow) };
};

const EVERY_STATE = ["running", "idle", "inactive", "archived"] as const;

/**
 * Every omo thread of the account in every workspace and state, or why the relay did not say:
 * the thread SDK's list; `omo thread list` only on an omo without the SDK.
 */
export const relayThreads = async (
  settings: Settings,
  signal?: AbortSignal,
): Promise<readonly Json[] | string> => {
  const read = withSdks(settings, async (_omo, threads) =>
    extractPayload(await threads.port.thread_list({ all_scope: true, state: EVERY_STATE })),
  );
  const listed = await Promise.race([reported(read), cut(signal)]);
  if (typeof listed === "string") return listed;
  const json: unknown =
    listed !== undefined
      ? listed
      : await askRelay(
          settings,
          ["thread", "list", "--all-scope", "--state", EVERY_STATE.join(","), "--json"],
          signal,
        ).then((said) => (typeof said === "string" ? said : said.json));
  if (typeof json === "string") return json;
  if (isRecord(json) && json["kind"] === "error")
    return refusalFromTool("thread_list", json).message;
  const threads = isRecord(json) && json["kind"] === "ok" ? json["threads"] : undefined;
  if (!Array.isArray(threads)) return `omo thread list answered: no thread list`;
  return threads.filter(isRecord);
};

/** True when the relay lists `device` (an id or a name; `local` is this machine's row) online. */
export const onlineOnRelay = (relay: Relay, device: string): boolean =>
  relay.rows.some(
    (row) => row.online && (device === LOCAL ? row.self : row.id === device || row.name === device),
  );
