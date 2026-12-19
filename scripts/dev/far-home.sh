#!/usr/bin/env bash
# A disposable checkout and home for exercising the harness over real ssh.
set -euo pipefail
umask 077
usage() {
  echo "usage: far-home.sh make <dir> <git ref> | reach <dir> <absolute remote home> | remove <dir>" >&2
  exit 2
}
[[ $# -ge 2 && -n $2 ]] || usage
dir=$2
[[ $dir == /* ]] || dir=$PWD/$dir
home=$dir/home
skill=$home/.agents/skills/omo-harness
owned() {
  [[ ! -L $dir && -f $dir/.far-home && $(cd "$dir" && pwd -P) == "$(<"$dir/.far-home")" ]] ||
    { echo "not a far-home directory: $dir" >&2; exit 1; }
}

case $1 in
  make)
    [[ $# == 3 ]] || usage
    root=$(cd "$(dirname "$0")/../.." && pwd -P)
    ref=$(git -C "$root" rev-parse --verify --end-of-options "$3^{commit}")
    mkdir -- "$dir"
    trap 'rm -rf -- "$dir"' EXIT
    (cd "$dir" && pwd -P) > "$dir/.far-home"
    mkdir -p "$home/.agents/skills" "$home/.config/omo-harness/drivers" \
      "$home/.local/bin" "$home/.local/state/omo-harness"
    git clone --quiet --no-checkout -- "$root" "$skill"
    git -C "$skill" checkout --quiet --detach "$ref"
    ln -s "$HOME/.bun" "$home/.bun"
    cp "$skill/scripts/examples/driver-example.ts" "$home/.config/omo-harness/drivers/example.ts"
    ln -s "$skill/scripts/tests/support/fake-echo.ts" "$home/.local/bin/echo-harness"
    trap - EXIT
    printf 'FAR_HOME=%s\n' "$home"
    ;;
  reach)
    [[ $# == 3 && $3 == /* ]] || usage
    owned
    ssh=$(command -p -v ssh) || {
      echo 'far-home.sh: ssh not found on the default PATH' >&2
      exit 1
    }
    mkdir -p "$dir/bin"
    # The final argument is the single remote line from reach.ts. Keep every
    # preceding ssh option and the destination as separate arguments.
    remote=${3//\'/\'\\\'\'}
    {
      printf '#!/usr/bin/env bash\nset -eu\n'
      printf 'prefix=%q\n' "export HOME='$remote'; "
      printf 'exec %q "${@:1:$#-1}" "$prefix${!#}"\n' "$ssh"
    } > "$dir/bin/ssh"
    chmod 700 "$dir/bin/ssh"
    printf 'REACH_PATH=%s\n' "$dir/bin"
    ;;
  remove)
    [[ $# == 2 ]] || usage
    owned
    rm -rf -- "$dir"
    printf 'REMOVED %s\n' "$dir"
    ;;
  *) usage ;;
esac
