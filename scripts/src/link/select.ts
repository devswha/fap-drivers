import type { Settings } from "../core/env-secrets/env.ts";
import { Refusal } from "../core/primitives/result.ts";
import { transportOf } from "../device/reach.ts";
import { lineTo, type Line } from "./line.ts";
import type { Clock, PipeProvider } from "./pipe.ts";
import { canRunCommand, pipeProvider } from "./providers.ts";
import { chooseRoute, fresh, keptOldSkill, recordOf, STALE_AFTER_MS } from "./record.ts";
import { envNotPrivate } from "./stdio.ts";
import { hostSetting } from "../core/primitives/host-names.ts";

// Which route a call to another machine takes. It is decided before the first call of a caller to
// a device, and every later call of that caller rides it for as long as a link record is trusted
// (record.ts STALE_AFTER_MS); the call after that decides again. FAP_DRIVERS_LINK=exec keeps
// today's per-call route and FAP_DRIVERS_LINK=pipe requires a pipe; otherwise the pipes the caller
// passed to connect({ pipes }) are asked first, in their order, then a pipe where one can be held
// (providers.ts), else the per-call route. A pipe is chosen by opening it and asking hello; a
// passed pipe that answers nothing for the device passes the choice to the next. The one answer
// that falls back is a skill without `link serve`, and only before any call was written on the
// pipe: the per-call route then serves it, and the link record keeps that for ten minutes.
// Anything else that keeps a pipe from opening fails the call, and no other route is tried. The
// route chosen is written to the link record once the machine behind the name has answered. The
// link a choice hands out is selected.ts's.

type Choice = { readonly route: "exec" } | { readonly route: "pipe"; readonly line: Line };

const EXEC: Choice = { route: "exec" };

// A caller is what decides its route: its state folder, its home, the environment its processes
// see and the pipes it passed to connect(), each told apart by identity. Two clients that agree
// on all four are the same caller and share one pipe per device; each call still carries its own
// client's facts (link/stdio.ts). The choices are held per caller, then per device.
type Held = { readonly choice: Promise<Choice>; readonly at: number };
const choices = new Map<string, Map<string, Held>>();
const passedIds = new WeakMap<PipeProvider, number>();
let passedCount = 0;

const idOf = (passed: PipeProvider): number => {
  const known = passedIds.get(passed);
  if (known !== undefined) return known;
  passedCount += 1;
  passedIds.set(passed, passedCount);
  return passedCount;
};

const callerOf = (settings: Settings): string => {
  const env = Object.entries(settings.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const pipes = (settings.pipes ?? []).map(idOf).join(" ");
  return [settings.stateDir, settings.home, Bun.hash(JSON.stringify(env)), pipes].join("\n");
};

const heldBy = (settings: Settings): Map<string, Held> => {
  const caller = callerOf(settings);
  const known = choices.get(caller);
  if (known !== undefined) return known;
  const held = new Map<string, Held>();
  choices.set(caller, held);
  return held;
};

const noPipe = (device: string): Refusal =>
  new Refusal(
    "unsupported",
    `FAP_DRIVERS_LINK=pipe asks for a pipe to ${device}, and none can be held: herdr-core returns a command's output only once it has exited.`,
    {
      next_action: `Pass connect({ pipes }) a provider that serves "${device}", configure a command for it in ~/.config/fap-drivers/links.json, reach it over ssh (FAP_DRIVERS_TRANSPORT=ssh), or unset FAP_DRIVERS_LINK.`,
      details: { device, reason: "no_pipe", link: { phase: "not_reached", route: "pipe" } },
    },
  );

const linkServeMissing = (device: string, found: Refusal): Refusal =>
  new Refusal(
    "unsupported",
    `The skill on ${device} has no \`link serve\`, and no other route may reach it.`,
    {
      next_action: `Update the skill there with device("${device}").install(), then call again.`,
      details: {
        ...found.body.details,
        device,
        reason: "link_serve_missing",
        link: { phase: "not_reached", route: "pipe" },
      },
    },
  );

const reasonOf = (error: unknown): unknown =>
  error instanceof Refusal ? error.body.details?.["reason"] : undefined;

// One pipe as the route: refused before it opens when the caller was given env and the pipe is
// not private, so not a byte crosses it; chosen once it answers hello.
const pipeOver = async (
  settings: Settings,
  device: string,
  provider: PipeProvider,
  clock: Clock,
): Promise<Choice> => {
  const required = hostSetting(settings.env, "FAP_DRIVERS_LINK") === "pipe";
  if (settings.env_given && !provider.private) throw envNotPrivate(device, provider.name);
  const via = provider.name;
  if (!required && keptOldSkill(await recordOf(settings.stateDir, device), via, clock.now))
    return EXEC;
  const line = lineTo(settings, device, provider, clock);
  try {
    await line.session();
  } catch (error) {
    if (!(error instanceof Refusal) || error.body.details?.["reason"] !== "old_skill") throw error;
    // The fall back is recorded as the route chosen: a pipe the caller requires, or one with no
    // command to run on that machine instead, takes no route at all.
    if (required || !canRunCommand(settings)) throw linkServeMissing(device, error);
    await chooseRoute(settings, device, { kind: "exec", via, reason: "old_skill" }, clock.now);
    return EXEC;
  }
  await chooseRoute(settings, device, { kind: "pipe", via }, clock.now);
  return { route: "pipe", line };
};

// The per-call route as the route chosen. A record still trusted vouches for the machine, so the
// choice is written now over the pipe it may name; otherwise the hello the route's first call
// asks writes it (gate.ts), and a machine that never answers gets no record. A per-call route the
// record keeps already (an old skill's fall back among them) stands, and with neither hc nor ssh
// to run a command there the route carries nothing to record.
const perCall = async (settings: Settings, device: string, clock: Clock): Promise<Choice> => {
  const record = await recordOf(settings.stateDir, device);
  if (fresh(record, clock.now) && record?.route?.kind !== "exec" && canRunCommand(settings))
    await chooseRoute(settings, device, { kind: "exec", via: transportOf(settings) }, clock.now);
  return EXEC;
};

const decide = async (settings: Settings, device: string, clock: Clock): Promise<Choice> => {
  const forced = hostSetting(settings.env, "FAP_DRIVERS_LINK");
  if (forced === "exec") return perCall(settings, device, clock);
  for (const passed of settings.pipes ?? []) {
    try {
      return await pipeOver(settings, device, passed, clock);
    } catch (error) {
      if (reasonOf(error) !== "not_served") throw error;
    }
  }
  const provider = await pipeProvider(settings, device);
  if (provider === undefined) {
    if (forced === "pipe") throw noPipe(device);
    return perCall(settings, device, clock);
  }
  return pipeOver(settings, device, provider, clock);
};

// A choice let go of ends its pipe, once it is made; a choice that failed holds none. A retired
// pipe takes no new request and ends once nothing rides it, at once when nothing does.
const ended = async ({ choice }: Held): Promise<void> => {
  const made = await choice.catch(() => undefined);
  if (made?.route === "pipe") await made.line.close();
};
const retired = async ({ choice }: Held): Promise<void> => {
  const made = await choice.catch(() => undefined);
  if (made?.route === "pipe") await made.line.retire();
};

/** The route `settings`' caller takes to `device`: the one it holds, or one decided now. */
export const choiceFor = (settings: Settings, device: string, clock: Clock): Promise<Choice> => {
  const held = heldBy(settings);
  const known = held.get(device);
  if (known !== undefined && clock.now() - known.at < STALE_AFTER_MS) return known.choice;
  // The pipe of a choice past its time takes nothing new, and ends once what rides it is done.
  if (known !== undefined) void retired(known);
  const entry: Held = { choice: decide(settings, device, clock), at: clock.now() };
  held.set(device, entry);
  // A decision that failed is made again at the next call; the device may be back by then.
  entry.choice.catch(() => {
    if (held.get(device) === entry) held.delete(device);
  });
  return entry.choice;
};

/** Ends the pipe `settings`' caller holds to `device`, if any; its next call decides again. */
export const letGo = async (settings: Settings, device: string): Promise<void> => {
  const held = choices.get(callerOf(settings));
  const known = held?.get(device);
  if (known === undefined) return;
  held?.delete(device);
  await ended(known);
};

/**
 * Lets every choice of `settings`' caller go: each pipe it held is retired, so what another client
 * of the caller still rides there goes on, and the next call to a device decides its route again.
 */
export const retireLinks = async (settings: Settings): Promise<void> => {
  const caller = callerOf(settings);
  const devices = choices.get(caller);
  choices.delete(caller);
  await Promise.all([...(devices?.values() ?? [])].map(retired));
};

/** Ends every pipe this process holds at once, whatever rides it; each next call decides again. */
export const closeLinks = async (): Promise<void> => {
  const held = [...choices.values()].flatMap((devices) => [...devices.values()]);
  choices.clear();
  await Promise.all(held.map(ended));
};
