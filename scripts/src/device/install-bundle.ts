import { join } from "node:path";
import type { Settings } from "../core/env-secrets/env.ts";
import { OLD_SHIPPED } from "../core/primitives/host-names.ts";
import { LOCAL, runScript } from "./reach.ts";

/** Where install keeps the skill's checkout on every machine, under its home. */
export const CHECKOUT = ".fap-drivers-skill-src";
/** The one ref a shipped bundle carries. */
export const SHIPPED = "refs/fap-drivers/install";
/** git with the GitHub CLI's credential where gh is installed. */
export const FETCH = `fetch() {
  if command -v gh >/dev/null 2>&1; then
    git -c credential.helper= -c credential.helper='!gh auth git-credential' "$@"
  else
    git "$@"
  fi
}`;

// Run on the caller: the first line is the commit $2 names in the checkout at $1, the rest a
// base64 git bundle of that commit and its history. A caller that reaches the repository fetches
// first, so origin/master is the repository's and not a stale copy. The bundle is cut from a scratch
// repository that borrows the checkout's objects, so the checkout's own refs are never touched.
const BUNDLE_SCRIPT = `set -e
${FETCH}
if GIT_TERMINAL_PROMPT=0 fetch -C "$1" ls-remote -q origin HEAD >/dev/null 2>&1; then
  fetch -C "$1" fetch -q --prune origin
fi
commit=$(git -C "$1" rev-parse --verify -q "$2^{commit}") || { echo "$2 names no commit in $1" >&2; exit 1; }
objects="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)/objects"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
git init -q --bare "$scratch/ship"
echo "$objects" >"$scratch/ship/objects/info/alternates"
git -C "$scratch/ship" update-ref ${SHIPPED} "$commit"
git -C "$scratch/ship" update-ref ${OLD_SHIPPED} "$commit"
git -C "$scratch/ship" bundle create -q "$scratch/bundle" ${SHIPPED} ${OLD_SHIPPED}
echo "$commit"
base64 <"$scratch/bundle"
`;

/** A commit and a base64 git bundle of it, for a machine whose git cannot reach the repository. */
export type Shipment = { readonly shipped: string; readonly bundle: string };

/** What a machine without the repository is answered when the caller could not cut a bundle. */
export const noBundle = (ref: string, why: string): string =>
  `no GitHub access there, and no bundle of ${ref} here: ${why}`;

/** A bundle of `ref` as the caller's own checkout resolves it, or why there is none. */
export const cutBundle = async (
  settings: Settings,
  ref: string,
): Promise<Shipment | { readonly failed: string }> => {
  const cut = await runScript(settings, {
    device: LOCAL,
    script: BUNDLE_SCRIPT,
    args: [join(settings.home, CHECKOUT), ref],
    timeout_s: 300,
  });
  if (cut.exit_code !== 0) return { failed: `${cut.stdout}${cut.stderr}`.trim().slice(-400) };
  const [shipped = "", ...bundle] = cut.stdout.split("\n");
  return { shipped, bundle: bundle.join("\n") };
};
