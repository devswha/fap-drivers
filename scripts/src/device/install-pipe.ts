import type { Settings } from "../core/env-secrets/env.ts";
import type { Json } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";
import { conforms, opt } from "../core/views/view-codec.ts";
import type { Line } from "../link/line.ts";
import { systemClock } from "../link/pipe.ts";
import { pipeProvider } from "../link/providers.ts";
import { dropVolatile } from "../link/record.ts";
import { choiceFor, letGo } from "../link/select.ts";
import { lineLink } from "../link/stdio.ts";
import { cutBundle, noBundle, type Shipment } from "./install-bundle.ts";
import type { Installed } from "./install.ts";

// A machine the Link reaches through a command in links.json or a pipe passed to connect({ pipes })
// may be one herdr-core and ssh do not know by its name (another port, a jump host, a container),
// so install rides that pipe: the skill there installs itself, as `cli.ts install` does on its own
// machine. When its git cannot reach the repository it says so, and is sent a bundle of the
// caller's checkout in the same call's parameters. ssh's own pipe reaches what one command over
// ssh reaches, so a machine on it is installed with one command, which needs no skill there yet.

const INSTALL_TIMEOUT_S = 300;
const DEFAULT_REF = "origin/master";

const ANSWER = {
  fields: {
    ok: "flag",
    bun: "flag",
    claude_sdk: "flag",
    head: opt("text"),
    shipped: opt("text"),
    detail: opt("text"),
    repository_unreachable: opt("flag"),
  },
} as const;

/** The pipe the Link chose to `device`, when that is how install reaches it; else none. */
export const installPipe = async (
  settings: Settings,
  device: string,
): Promise<Line | undefined> => {
  const passed = (settings.pipes ?? []).length > 0;
  if (!passed && (await pipeProvider(settings, device))?.name !== "command") return undefined;
  let choice;
  try {
    choice = await choiceFor(settings, device, systemClock);
  } catch (error) {
    if (!(error instanceof Refusal) || error.body.code !== "device_unavailable") throw error;
    throw new Refusal(error.body.code, error.body.message, {
      ...error.body,
      next_action: `The pipe to ${device} starts the skill there, so a first install over it is made by hand: clone the skill to ~/.fap-drivers-skill-src and link ~/.agents/skills/fap-drivers to it, then device("${device}").install() updates it.`,
    });
  }
  return choice.route === "pipe" ? choice.line : undefined;
};

const asked = async (
  settings: Settings,
  device: string,
  line: Line,
  params: Json,
): Promise<Installed> => {
  const answered = await lineLink(settings, line).call("install", params, {
    timeout_s: INSTALL_TIMEOUT_S,
  });
  if (answered.kind === "error")
    throw new Refusal(answered.error.code, answered.error.message, answered.error);
  if (!conforms(ANSWER, answered)) {
    throw new Refusal("device_unavailable", `${device} answered install with no install result.`, {
      details: { device, output: JSON.stringify(answered).slice(-400) },
    });
  }
  const { ok, bun, claude_sdk, head, shipped, detail, repository_unreachable } = answered;
  return {
    device,
    ok,
    bun,
    claude_sdk,
    ...(head === undefined ? {} : { head }),
    ...(shipped === undefined ? {} : { shipped }),
    ...(detail === undefined ? {} : { detail }),
    ...(repository_unreachable === true ? { repository_unreachable } : {}),
  };
};

/**
 * Installs the skill on `device` at `ref` by asking the skill there over `line`, from `shipment`
 * when the caller hands one.
 */
export const installOverPipe = async (
  settings: Settings,
  device: string,
  line: Line,
  ref: string | undefined,
  shipment: Shipment | undefined,
): Promise<Installed> => {
  const first = await asked(settings, device, line, {
    ...(ref === undefined ? {} : { ref }),
    ...shipment,
  });
  let done = first;
  if (first.repository_unreachable === true && shipment === undefined) {
    const shipping = ref ?? DEFAULT_REF;
    const cut = await cutBundle(settings, shipping);
    done =
      "failed" in cut
        ? { ...first, detail: noBundle(shipping, cut.failed) }
        : { ...(await asked(settings, device, line, { ref: shipping, ...cut })), bun: first.bun };
  }
  if (done.ok) {
    // The skill there answers new ops now: what was learned about the old one is dropped, and the
    // pipe to its old `link serve` ends, so the next call opens one to the new skill.
    await dropVolatile(settings, device);
    await letGo(settings, device);
  }
  return done;
};
