import type { Settings } from "../core/env-secrets/env.ts";
import { isRecord } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";
import { checkReachName } from "../core/thread-store/target.ts";
import { reachLost } from "../link/outcome.ts";
import { dropVolatile } from "../link/record.ts";
import { SDK_PACKAGE, SDK_PIN } from "../drivers/claude-sdk/load.ts";
import { CHECKOUT, cutBundle, FETCH, noBundle, SHIPPED, type Shipment } from "./install-bundle.ts";
import { installOverPipe, installPipe } from "./install-pipe.ts";
import { LOCAL, runScript, transportOf, type Output } from "./reach.ts";
import { OLD_SKILL } from "../core/primitives/host-names.ts";
import type { Params } from "./client-types.ts";

/** install's input as its schema types it: `ref` is what to check out, origin/master by default. */
export type InstallParams = Params<"install">;

export type Installed = {
  readonly device: string;
  readonly ok: boolean;
  readonly head?: string;
  readonly bun: boolean;
  /** The Claude Agent SDK the claude `sdk` surface loads is installed outside the skill. */
  readonly claude_sdk: boolean;
  /** The commit shipped as a git bundle because that machine's git could not reach the repository. */
  readonly shipped?: string;
  /** That machine's git could not reach the repository, and nothing was shipped to it. */
  readonly repository_unreachable?: true;
  readonly detail?: string;
};

const REPOSITORY = "https://github.com/sisyphuslabs/fap-drivers";
const DEFAULT_REF = "origin/master";
const INSTALL_TIMEOUT_S = 300;

// bun is reported first, so an install that stops early still says what that PATH holds. A skill
// folder that is a plain copy would shadow the checkout and keep serving old files, so the script
// stops there (exit 3) before touching anything. When available, git asks the
// GitHub CLI for the credential, and a machine it cannot reach the repository from prints
// `access=none` and stops: a line only the script prints, never an exit code, which the reach may
// use for itself (herdr-core exits 4 for a machine it does not know). The caller then runs the script again with $2, the commit it resolved in its own
// checkout, and a git bundle of that commit (base64) on stdin: the credential never leaves the
// caller, and the far side checks out exactly the commit it was told, from a bundle git verified:
// it stops (exit 5) before touching its checkout when the bundle carries any other commit, and
// after it when HEAD is anything else.
// The Claude Agent SDK goes to ~/.config/fap-drivers, never into the skill tree; a machine
// without it still has the skill, and its claude threads run on the next surface.
/**
 * The install script for a skill kept at `repository`; $1 is the ref to check out (default
 * origin/master), and $2, when given, the commit shipped as a bundle on stdin.
 */
export const installScript = (repository: string): string => `set -e
PATH="$PATH:$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
echo "bun=$(command -v bun || true)"
src="$HOME/${CHECKOUT}"
link="$HOME/.agents/skills/fap-drivers"
if [ -e "$link" ] && [ ! -L "$link" ]; then echo "$link exists and is not a link" >&2; exit 3; fi
# A checkout made before the skill moved tracks the repository it moved from, and one made with a
# single branch asks for a ref this repository does not have: both are pointed here, once.
origin() {
  git -C "$src" remote add origin ${repository} 2>/dev/null ||
    git -C "$src" remote set-url origin ${repository}
  git -C "$src" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
}
${FETCH}
if [ -n "\${2:-}" ]; then
  bundle=$(mktemp)
  trap 'rm -f "$bundle"' EXIT
  base64 --decode >"$bundle"
  if [ ! -d "$src/.git" ]; then git init -q "$src"; fi
  origin
  git -C "$src" bundle verify -q "$bundle" >/dev/null
  git -C "$src" fetch -q "$bundle" ${SHIPPED}
  carried=$(git -C "$src" rev-parse FETCH_HEAD)
  if [ "$carried" != "$2" ]; then echo "the bundle carries $carried, not the shipped $2" >&2; exit 5; fi
  git -C "$src" checkout -q --detach "$2"
  if [ "$(git -C "$src" rev-parse HEAD)" != "$2" ]; then echo "checked out $(git -C "$src" rev-parse HEAD), not the shipped $2" >&2; exit 5; fi
else
  if ! GIT_TERMINAL_PROMPT=0 fetch ls-remote -q ${repository} HEAD >/dev/null 2>&1; then
    echo "access=none"; echo "no GitHub access" >&2; exit 1
  fi
  if [ ! -d "$src/.git" ]; then fetch clone -q ${repository} "$src"; fi
  origin
  # A branch deleted upstream leaves its tracking ref behind, and a later branch that uses the
  # name as a folder (docs, then docs/surfaces) cannot be stored beside it: prune before updating.
  fetch -C "$src" fetch -q --prune origin
  git -C "$src" checkout -q --detach "\${1:-${DEFAULT_REF}}"
fi
mkdir -p "$HOME/.agents/skills"
ln -sfn "$src" "$link"
sdk="$HOME/.config/fap-drivers"
# A machine set up before the rename keeps its config under the old name: it moves here, and the
# old path is left as a link so an older skill still finds it.
old="$HOME/.config/${OLD_SKILL}"
if [ ! -e "$sdk" ] && [ -d "$old" ] && [ ! -L "$old" ]; then mv "$old" "$sdk" && ln -s "$sdk" "$old"; fi
mkdir -p "$sdk"
# bun adds a package to the nearest package.json at or above the folder. Without one of its own
# here the SDK would land in a project further up, such as the home folder's, and still succeed.
if [ ! -f "$sdk/package.json" ]; then printf '{ "private": true }\\n' > "$sdk/package.json"; fi
if command -v bun >/dev/null 2>&1 && bun add --cwd "$sdk" ${SDK_PACKAGE}@${SDK_PIN} >/dev/null 2>&1 && [ -f "$sdk/node_modules/${SDK_PACKAGE}/package.json" ]; then
  echo "claude_sdk=1"
fi
echo "head=$(git -C "$src" rev-parse HEAD)"
`;

const SCRIPT = installScript(REPOSITORY);

const tailOf = (output: Output): string => `${output.stdout}${output.stderr}`.trim().slice(-400);

const field = (stdout: string, name: string): string | undefined =>
  stdout
    .split("\n")
    .find((line) => line.startsWith(`${name}=`))
    ?.slice(name.length + 1);

// A shipped commit is handed to git as a revision on that machine, so it is a whole object id and
// nothing git could read as an option; a bundle without one, or one without a bundle, is refused.
const shipmentOf = (params: InstallParams): Shipment | undefined => {
  const { shipped, bundle } = params;
  if (shipped === undefined && bundle === undefined) return undefined;
  if (
    shipped !== undefined &&
    bundle !== undefined &&
    /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(shipped)
  )
    return { shipped, bundle };
  throw new Refusal("invalid_arguments", "shipped must be a whole commit id, given with bundle.", {
    details: { reason: "shipment_invalid" },
  });
};

// The script printed its bun line first, so a failure with none is the reach's own. One whose
// words prove it never started the script (a machine herdr-core does not know, an ssh session
// that never opened) says the machine was not reached, naming the reach.
const reached = (settings: Settings, device: string, output: Output): void => {
  if (output.exit_code === 0 || field(output.stdout, "bun") !== undefined) return;
  const via = transportOf(settings);
  const lost = reachLost(via, device, output);
  const link = lost.body.details?.["link"];
  if (!isRecord(link) || link["phase"] !== "not_reached") return;
  throw new Refusal(
    "device_unavailable",
    `${via} did not reach ${device}: nothing was installed.`,
    {
      next_action: `Check that ${via} reaches "${device}" (devices() lists what it knows), or configure a pipe for it in ~/.config/fap-drivers/links.json.`,
      details: { ...lost.body.details, via },
    },
  );
};

const answerOf = async (
  settings: Settings,
  device: string,
  tried: Output,
  output: Output,
  shipped?: string,
): Promise<Installed> => {
  const head = field(output.stdout, "head");
  const ok = output.exit_code === 0 && head !== undefined;
  const unreachable = field(output.stdout, "access") === "none";
  // The skill there answers new ops now, so what was learned about the old one is dropped; the
  // host id stays, because an install never changes the machine behind the name.
  if (ok) await dropVolatile(settings, device);
  const detail = unreachable ? output.stderr.trim() : `exit ${output.exit_code}: ${tailOf(output)}`;
  return {
    device,
    ok,
    bun: (field(tried.stdout, "bun") ?? "") !== "",
    claude_sdk: field(output.stdout, "claude_sdk") === "1",
    ...(head === undefined ? {} : { head }),
    ...(shipped === undefined ? {} : { shipped }),
    ...(unreachable && shipped === undefined ? { repository_unreachable: true } : {}),
    ...(ok ? {} : { detail }),
  };
};

// One command on this machine or over herdr-core or ssh. A machine whose git cannot reach the
// repository is run again with a bundle of the caller's checkout; this machine itself has nothing
// to ship from, and a shipment it was handed is checked out as it came.
const overReach = async (
  settings: Settings,
  device: string,
  ref: string,
  shipment: Shipment | undefined,
): Promise<Installed> => {
  const run = (args: readonly string[], stdin?: string) =>
    runScript(settings, {
      device,
      script: SCRIPT,
      args,
      ...(stdin === undefined ? {} : { stdin }),
      timeout_s: INSTALL_TIMEOUT_S,
    });
  const tried =
    shipment === undefined ? await run([ref]) : await run([ref, shipment.shipped], shipment.bundle);
  if (device !== LOCAL) reached(settings, device, tried);
  if (device === LOCAL || shipment !== undefined || field(tried.stdout, "access") !== "none")
    return answerOf(settings, device, tried, tried, shipment?.shipped);
  const shipping = ref === "" ? DEFAULT_REF : ref;
  const cut = await cutBundle(settings, shipping);
  if ("failed" in cut) {
    const answered = await answerOf(settings, device, tried, tried);
    return { ...answered, detail: noBundle(shipping, cut.failed) };
  }
  const output = await run([shipping, cut.shipped], cut.bundle);
  reached(settings, device, output);
  return answerOf(settings, device, tried, output, cut.shipped);
};

/**
 * Clones or updates the skill on `device` and links it where agents look for skills, over the
 * route the Link takes there: a pipe from links.json or connect({ pipes }), else herdr-core or ssh.
 */
export const installSkill = async (
  settings: Settings,
  device: string,
  params: InstallParams,
): Promise<Installed> => {
  const shipment = shipmentOf(params);
  try {
    if (device === LOCAL) return await overReach(settings, device, params.ref ?? "", shipment);
    checkReachName(device);
    const line = await installPipe(settings, device);
    if (line !== undefined)
      return await installOverPipe(settings, device, line, params.ref, shipment);
    return await overReach(settings, device, params.ref ?? "", shipment);
  } catch (error) {
    // A machine that was not reached is the answer; what keeps this caller from running the
    // install at all (a bad name, no reach, an unreadable links.json) is said in its result.
    if (error instanceof Refusal && error.body.code !== "device_unavailable") {
      return { device, ok: false, bun: false, claude_sdk: false, detail: error.message };
    }
    throw error;
  }
};
