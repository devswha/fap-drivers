#!/bin/sh
# usage: remote-check.sh <device> [command...]
# Checks the working tree as it is, uncommitted changes included, on another machine over
# herdr-core: the scripts folder is copied there, dependencies are installed once and kept, and
# the command (default: bun run verify) runs in it. Prints CHECK_RC=<rc>.
set -eu
device="${1:?usage: remote-check.sh <device> [command...]}"
shift
root="$(cd "$(dirname "$0")/../.." && pwd)"
key="$(basename "$root")"
[ "$#" -gt 0 ] || set -- bun run verify
script='set -u
PATH="$PATH:$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
dir="$HOME/omo-runs/omo-harness-skill/check-$1"; shift
mkdir -p "$dir/scripts"
find "$dir/scripts" -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} +
rm -rf "$dir/SKILL.md" "$dir/references" "$dir/evals"
base64 -d | tar xzf - -C "$dir"
cd "$dir/scripts"
run="$(mktemp -d)"
export TMPDIR="$run" BUN_RUNTIME_TRANSPILER_CACHE_PATH="$run/bun-transpiler" CI=1
rc=0
bun install --frozen-lockfile >"$run/install.log" 2>&1 || { tail -20 "$run/install.log"; rc=93; }
if [ "$rc" = 0 ]; then "$@" >"$run/out.log" 2>&1 || rc=$?; tail -60 "$run/out.log"; fi
cd /; rm -rf "$run"
echo "CHECK_RC=$rc"'
# The skill text travels too, so the tests that read SKILL.md and references/ run there.
tar czf - -C "$root" --exclude node_modules scripts SKILL.md references evals | base64 |
  hc exec --on "$device" --timeout 600 -i -- sh -c "$script" sh "$key" "$@"
