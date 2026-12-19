#!/bin/sh
# usage: remote-verify.sh <device> <git ref>
# Runs the whole verify suite for one commit on another machine over herdr-core and prints
# VERIFY_RC=<rc>. The repository can be private, so git asks the GitHub CLI for the credential.
set -eu
device="${1:?usage: remote-verify.sh <device> <git ref>}"
ref="${2:?usage: remote-verify.sh <device> <git ref>}"
script='set -u
PATH="$PATH:$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
dir="$HOME/omo-runs/omo-harness-skill/src"
fetch() { git -c credential.helper= -c credential.helper="!gh auth git-credential" "$@"; }
mkdir -p "$HOME/omo-runs/omo-harness-skill"
if [ ! -d "$dir/.git" ]; then fetch clone -q https://github.com/code-yeongyu/omo-harness-skill "$dir" || { echo "VERIFY_RC=90"; exit 0; }; fi
fetch -C "$dir" fetch -q origin "+refs/heads/*:refs/remotes/origin/*" || { echo "VERIFY_RC=91"; exit 0; }
git -C "$dir" checkout -q --detach "$1" || { echo "VERIFY_RC=92"; exit 0; }
echo "HEAD=$(git -C "$dir" rev-parse HEAD)"
cd "$dir/scripts"
run="$(mktemp -d)"
export TMPDIR="$run" BUN_RUNTIME_TRANSPILER_CACHE_PATH="$run/bun-transpiler" CI=1
rc=0
bun install --frozen-lockfile >"$run/install.log" 2>&1 || { tail -20 "$run/install.log"; rc=93; }
if [ "$rc" = 0 ]; then bun run verify >"$run/verify.log" 2>&1 || rc=$?; tail -40 "$run/verify.log"; fi
cd /; rm -rf "$run"
echo "VERIFY_RC=$rc"'
exec hc exec --on "$device" --timeout 600 -- sh -c "$script" sh "$ref"
