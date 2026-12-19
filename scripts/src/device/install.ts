import type { Settings } from "../core/env.ts";
import { Refusal } from "../core/result.ts";
import { checkReachName } from "../core/target.ts";
import { dropVolatile } from "../link/record.ts";
import { SDK_PACKAGE, SDK_PIN } from "../drivers/claude-sdk/load.ts";
import { LOCAL, runScript } from "./reach.ts";

export type InstallParams = {
  /** Commit, tag or branch to check out. Default: the tip of origin/main. */
  readonly ref?: string;
};

export type Installed = {
  readonly device: string;
  readonly ok: boolean;
  readonly head?: string;
  readonly bun: boolean;
  /** The Claude Agent SDK the claude `sdk` surface loads is installed outside the skill. */
  readonly claude_sdk: boolean;
  readonly detail?: string;
};

const REPOSITORY = "https://github.com/code-yeongyu/omo-harness-skill";
const NO_ACCESS = 4;

// A skill folder that is a plain copy would shadow the checkout and keep serving old files, so
// the script stops there (exit 3) before touching anything. The repository is private, so git
// asks the GitHub CLI for the credential, and a machine it cannot reach the repository from
// stops with exit 4; such a machine is installed by shipping a git bundle over the reach.
// The Claude Agent SDK goes to ~/.config/omo-harness, never into the skill tree; a machine
// without it still has the skill, and its claude threads run on the next surface.
/** The install script for a skill kept at `repository`; $1 is the commit to check out (default origin/main). */
export const installScript = (repository: string): string => `set -e
PATH="$PATH:$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
src="$HOME/.omo-harness-skill-src"
link="$HOME/.agents/skills/omo-harness"
if [ -e "$link" ] && [ ! -L "$link" ]; then echo "$link exists and is not a link" >&2; exit 3; fi
fetch() {
  if command -v gh >/dev/null 2>&1; then
    git -c credential.helper= -c credential.helper='!gh auth git-credential' "$@"
  else
    git "$@"
  fi
}
if ! GIT_TERMINAL_PROMPT=0 fetch ls-remote -q ${repository} HEAD >/dev/null 2>&1; then
  echo "no GitHub access" >&2; exit ${NO_ACCESS}
fi
if [ ! -d "$src/.git" ]; then fetch clone -q ${repository} "$src"; fi
# A branch deleted upstream leaves its tracking ref behind, and a later branch that uses the
# name as a folder (docs, then docs/surfaces) cannot be stored beside it: prune before updating.
fetch -C "$src" fetch -q --prune origin
git -C "$src" checkout -q --detach "\${1:-origin/main}"
mkdir -p "$HOME/.agents/skills"
ln -sfn "$src" "$link"
sdk="$HOME/.config/omo-harness"
mkdir -p "$sdk"
# bun adds a package to the nearest package.json at or above the folder. Without one of its own
# here the SDK would land in a project further up, such as the home folder's, and still succeed.
if [ ! -f "$sdk/package.json" ]; then printf '{ "private": true }\\n' > "$sdk/package.json"; fi
if command -v bun >/dev/null 2>&1 && bun add --cwd "$sdk" ${SDK_PACKAGE}@${SDK_PIN} >/dev/null 2>&1 && [ -f "$sdk/node_modules/${SDK_PACKAGE}/package.json" ]; then
  echo "claude_sdk=1"
fi
echo "head=$(git -C "$src" rev-parse HEAD)"
echo "bun=$(command -v bun || true)"
`;

const SCRIPT = installScript(REPOSITORY);

const field = (stdout: string, name: string): string | undefined =>
  stdout
    .split("\n")
    .find((line) => line.startsWith(`${name}=`))
    ?.slice(name.length + 1);

/** Clones or updates the skill on `device` and links it where agents look for skills. */
export const installSkill = async (
  settings: Settings,
  device: string,
  params: InstallParams,
): Promise<Installed> => {
  if (device !== LOCAL) checkReachName(device);
  try {
    const output = await runScript(settings, {
      device,
      script: SCRIPT,
      args: [params.ref ?? ""],
      timeout_s: 300,
    });
    const head = field(output.stdout, "head");
    const ok = output.exit_code === 0 && head !== undefined;
    // The skill there answers new ops now, so what was learned about the old one is dropped; the
    // host id stays, because an install never changes the machine behind the name.
    if (ok) await dropVolatile(settings, device);
    const tail = `${output.stdout}${output.stderr}`.trim().slice(-400);
    const detail =
      output.exit_code === NO_ACCESS ? "no GitHub access" : `exit ${output.exit_code}: ${tail}`;
    return {
      device,
      ok,
      bun: (field(output.stdout, "bun") ?? "") !== "",
      claude_sdk: field(output.stdout, "claude_sdk") === "1",
      ...(head === undefined ? {} : { head }),
      ...(ok ? {} : { detail }),
    };
  } catch (error) {
    if (error instanceof Refusal) {
      return { device, ok: false, bun: false, claude_sdk: false, detail: error.message };
    }
    throw error;
  }
};
