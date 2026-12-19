// Brings up the herdr-core terminal a thread's agent runs in, before the bridge says ready. The
// hc calls and the pause between status checks come in, so it is tested without herdr-core.
import { asText, isRecord } from "../core/disk/files.ts";

export type Frame = Readonly<Record<string, unknown>>;
export type Hc = (...args: string[]) => Promise<{ readonly code: number; readonly out: string }>;
export type StartDeps = {
  readonly hc: Hc;
  readonly pause: (ms: number) => Promise<void>;
  readonly interactive?: "new" | "resume";
};

const BLOCKED_GRACE_MS = 30_000;
const IDLE_WAIT_S = 30;
const IDLE_WAITS = 4;

export const json = (text: string): Frame => {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : {};
  } catch (error) {
    if (error instanceof SyntaxError) return {};
    throw error;
  }
};

export const statusOf = async (hc: Hc, name: string): Promise<Frame> => {
  const current = await hc("get", name, "--json");
  if (current.code !== 0) return {};
  const status = json(current.out)["status"];
  return isRecord(status) ? status : {};
};

// A runner that died mid-turn leaves its agent working in the terminal; the core has already
// reported that turn lost, so its work is stopped before the next message goes in, never mixed
// into it.
const stopLeftover = async (
  name: string,
  { hc, pause }: StartDeps,
): Promise<string | undefined> => {
  if ((await statusOf(hc, name))["state"] !== "working") return undefined;
  await hc("interrupt", name);
  for (let waits = 0; waits < IDLE_WAITS; waits += 1) {
    await hc("wait", name, "--json", "--timeout", String(IDLE_WAIT_S));
    if ((await statusOf(hc, name))["state"] !== "working") return undefined;
    await pause(1000);
  }
  return `the agent in terminal ${name} is still working after an interrupt; stop it there (hc attach ${name}) and try again`;
};

export const acceptsInput = (state: string | undefined): boolean =>
  state === "idle" || state === "done";

/**
 * A native approval or folder trust dialog belongs to the person in the terminal. Keep the
 * turn open, emit one notice and poll for a state change. Never send a key to answer it.
 */
export const afterDialog = async (
  name: string,
  { hc, pause }: StartDeps,
  notify: (message: string) => void,
  interrupted: () => boolean,
): Promise<string | undefined> => {
  let state = asText((await statusOf(hc, name))["state"]);
  if (state !== "blocked") return state;
  notify(`Review the prompt in terminal ${name} (hc attach ${name}).`);
  for (let i = 0; i < 600 && !interrupted(); i += 1) {
    await pause(1000);
    state = asText((await statusOf(hc, name))["state"]);
    if (state !== "blocked") return state;
  }
  return state;
};

/** Interactive starts may still have a dialog. The turn waits for it before sending any text. */
export const startTerminal = async (
  name: string,
  agent: readonly string[],
  cwd: string,
  { hc, pause, interactive }: StartDeps,
): Promise<string | undefined> => {
  if ((await hc("get", name, "--json")).code !== 0) {
    if (interactive === "resume") return `cannot find the original interactive terminal ${name}`;
    const run = ["run", "--bg", "--no-notify", "--outlive-parent", "--name", name];
    const started = await hc(...run, "--cwd", cwd, "--", ...agent);
    if (started.code !== 0) return started.out.trim();
    await hc("wait", name, "--json", "--timeout", "120");
  } else if (interactive === "new") {
    return `terminal ${name} already exists. Choose a new thread.`;
  } else if (interactive === undefined) {
    const failed = await stopLeftover(name, { hc, pause });
    if (failed !== undefined) return failed;
  }
  // A first-run setup or a trust question is the agent's own, answered once by a person. An agent
  // also reads as blocked for a moment while it checks its own sign-in at start, so a question
  // counts only once it is still there after BLOCKED_GRACE_MS.
  let status = await statusOf(hc, name);
  if (interactive !== undefined && status["state"] === "blocked") return undefined;
  for (let waited = 0; status["state"] === "blocked" && waited < BLOCKED_GRACE_MS; waited += 1000) {
    await pause(1000);
    status = await statusOf(hc, name);
  }
  if (status["state"] === "blocked") {
    return `the agent in terminal ${name} is waiting on "${asText(status["msg"]) ?? "a question"}"; answer it there (hc attach ${name}) and try again`;
  }
  // A turn ends when herdr-core sees the agent stop working, so an agent it reports no status for
  // (still none after the start wait) would leave every turn waiting forever.
  const state = asText(status["state"]);
  if (state === undefined && interactive === undefined) {
    return `herdr-core reports no status for ${agent.join(" ")} in terminal ${name}, so a turn could never end; the terminal wire needs an agent herdr-core reports a status for`;
  }
  return acceptsInput(state)
    ? undefined
    : `terminal ${name} is ${state ?? "unverified"}. Check the terminal before sending.`;
};
