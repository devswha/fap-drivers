import type { Settings } from "../core/env-secrets/env.ts";
import { Refusal } from "../core/primitives/result.ts";
import { ERROR_REPLY, LINK_VERSIONS as VERSIONS } from "./frames.ts";
import { helloOf } from "./gate.ts";
import type { Hello } from "./link.ts";
import { helloLost, isOldSkill, linkFailure } from "./outcome.ts";
import type { Clock, Exit, Pipe, PipeProvider } from "./pipe.ts";
import { learn } from "./record.ts";
import { sessionOver, type Session } from "./session.ts";

// One pipe to a device, opened on first use with one hello and opened again, with a fresh hello,
// once the pipe it had ended or takes no new request (link/session.ts); that one is let go once
// what rides it is answered. Every caller of the device shares it: the frames of a call carry
// that caller's own facts (link/stdio.ts), so the pipe itself holds none.

const HELLO_MS = 30_000;

export type Opened = { readonly session: Session; readonly hello: Hello };

export type Line = {
  readonly device: string;
  readonly provider: PipeProvider;
  /** The clock its pipes' deadlines, and the pauses of what rides them, are measured by. */
  readonly clock: Clock;
  /** The open pipe and its hello: opened now when there is none. */
  readonly session: () => Promise<Opened>;
  readonly closing: () => boolean;
  /**
   * Lets the pipe it holds go: that pipe takes no new request and ends once nothing rides it. What
   * still rides the line afterwards opens a fresh pipe. Resolves once a pipe nothing rode has ended.
   */
  readonly retire: () => Promise<void>;
  /** Ends the pipe for good; a later session answers link_closed. Safe to call twice. */
  readonly close: () => Promise<void>;
};

const notServed = (device: string, provider: string): Refusal =>
  new Refusal("device_unavailable", `The ${provider} pipe does not serve ${device}.`, {
    next_action: `Pass connect({ pipes }) a provider that serves "${device}", then call again.`,
    details: { device, reason: "not_served", provider },
  });

const linkVersion = (device: string, link: number | string): Refusal =>
  new Refusal(
    "unsupported",
    `The skill on ${device} speaks link ${link}; this caller speaks link ${VERSIONS.join(", ")}.`,
    {
      next_action: `Update the skill on both machines with device(name).install(), then call again.`,
      details: { device, reason: "link_version", link, versions: [...VERSIONS] },
    },
  );

// A refusal raised before the call was sent says so, for the outcome table (omo-outcome.ts).
const unsent = ({ body }: Refusal): Refusal =>
  new Refusal(body.code, body.message, {
    ...body,
    details: { ...body.details, link: { phase: "not_reached", route: "pipe" } },
  });

// How the far end went away, given the time a process takes to report its exit after its output.
const ended = async (pipe: Pipe, clock: Clock): Promise<Exit | undefined> => {
  const wait = new AbortController();
  const late = clock.after(HELLO_MS, wait.signal).then(() => undefined);
  const exit = await Promise.race([pipe.ended, late]);
  wait.abort();
  return exit;
};

const open = async (
  settings: Settings,
  device: string,
  provider: PipeProvider,
  clock: Clock,
): Promise<Opened> => {
  let pipe: Pipe | undefined;
  try {
    pipe = await provider.open(device);
  } catch (error) {
    // A provider's own refusal (a missing program, a configuration it cannot read) speaks for
    // itself; anything else that stops the pipe from opening is a device that was not reached.
    if (error instanceof Refusal) throw unsent(error);
    if (!(error instanceof Error)) throw error;
    throw linkFailure(device, "not_reached", "hello_failed", error.message);
  }
  // A provider answers nothing for a device it does not serve: while the route is chosen that
  // passes the choice on (link/select.ts), and on a later open the call fails before a byte goes.
  if (pipe === undefined) throw unsent(notServed(device, provider.name));
  const session = sessionOver(pipe, clock);
  const sent = await session.request({ method: "hello", params: { versions: VERSIONS } }, HELLO_MS);
  if (sent.kind === "lost") {
    // A process that ended before it answered says, by how it ended, whether it is a skill
    // without the link; a pipe that stalled past the deadline says nothing more.
    const exit = sent.overdue === true ? undefined : await ended(pipe, clock);
    await session.close();
    if (exit !== undefined && isOldSkill(exit))
      throw linkFailure(device, "not_reached", "old_skill", exit.stderr);
    // ssh that ended with nothing on stdout may have said no machine has that name.
    const quiet = provider.name === "ssh" && exit?.stdout_bytes === 0 ? "ssh" : undefined;
    throw helloLost(device, "pipe", exit?.stderr ?? session.cause(), quiet);
  }
  // No pipe outlives an open that failed: it is ended before the failure goes on.
  const failed = async (error: unknown): Promise<never> => {
    await session.close();
    throw error;
  };
  const { reply } = sent;
  // A host that speaks none of the offered versions says which it does speak.
  const spoken = "error" in reply ? reply.error.data?.["versions"] : undefined;
  if ("error" in reply && reply.error.code === ERROR_REPLY.link_version && Array.isArray(spoken))
    return failed(linkVersion(device, spoken.join(", ")));
  if ("error" in reply)
    return failed(linkFailure(device, "not_reached", "hello_failed", reply.error.message));
  const link = reply.result["link"];
  if (typeof link === "number" && !VERSIONS.includes(link))
    return failed(linkVersion(device, link));
  const hello = helloOf(reply.result);
  if (hello === undefined)
    return failed(linkFailure(device, "not_reached", "hello_failed", JSON.stringify(reply.result)));
  try {
    await learn(settings, device, hello, clock.now);
  } catch (error) {
    return failed(error instanceof Refusal ? unsent(error) : error);
  }
  return { session, hello };
};

export const lineTo = (
  settings: Settings,
  device: string,
  provider: PipeProvider,
  clock: Clock,
): Line => {
  let current: Promise<Opened> | undefined;
  let live: Opened | undefined;
  let closing: Promise<void> | undefined;
  const session = (): Promise<Opened> => {
    if (closing !== undefined)
      return Promise.reject(linkFailure(device, "not_reached", "link_closed"));
    if (live !== undefined && !live.session.takes()) {
      void live.session.retire();
      current = undefined;
    }
    if (current === undefined) {
      const opening = open(settings, device, provider, clock);
      current = opening;
      live = undefined;
      const forget = (): void => {
        if (current === opening) current = undefined;
      };
      void opening.then((opened) => {
        if (current === opening) live = opened;
        return opened.session.gone.then(forget);
      }, forget);
    }
    return current;
  };
  return {
    device,
    provider,
    clock,
    session,
    closing: () => closing !== undefined,
    retire: async () => {
      const opened = await current?.catch(() => undefined);
      await opened?.session.retire();
    },
    close: () => {
      closing ??= (async () => {
        const opening = current;
        current = undefined;
        // An open that failed was answered to whoever started it; there is nothing to end.
        const opened = await opening?.catch(() => undefined);
        await opened?.session.farewell();
      })();
      return closing;
    },
  };
};
