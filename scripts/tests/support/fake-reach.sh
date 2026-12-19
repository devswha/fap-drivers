#!/bin/sh
# Stands in for both hc and ssh (linked under either name). "Another machine" is a second home
# on this one, $FAKE_REMOTE_HOME: the command runs here with that home, the default state folder
# under it, and none of the caller's session, as a real remote shell would.
# FAKE_REMOTE_MACHINE=<name> is the machine name the far side reports for itself.
# Switches: FAKE_REACH_FAIL=<code> exit with that code as a dead link does; FAKE_REACH_OUTPUT=<text>
# print it and exit 0 without running anything; FAKE_REACH_DROP=<file> the first event stream
# exits at once and creates the file, later ones run (an `hc run` prints its output only once
# its command has exited, as the real one does); FAKE_REACH_CUT=<file> the device answers first
# and then the link is cut, creating the file: the first event stream right after its first line,
# or the second poll at once; FAKE_HC_BG_FAIL=<file> an `hc run --bg` cannot start its terminal
# while <file> exists; FAKE_HC_CLEAN_ENV=1 a reached command and an `hc run --bg` terminal
# start without the caller's environment, as real ones start with herdr-core's: only PATH, HOME
# and the names a stand-in machine needs (its fakes' own switches included) are kept;
# FAKE_HC_BG_PRELOAD=<file> an `hc run --bg` terminal's Bun processes preload <file> (a fault a
# test injects into the runner it starts);
# FAKE_REACH_LOG=<file> one line
# "<program> <call|stream|terminal|roster|link> <pid>" per start, `link` for a pipe opened to
# `link serve`. A reach started from inside a reached command is one hop further, and past
# FAKE_REACH_MAX_HOPS (default 4) it fails like a dead link, so a call that fans out in a circle
# ends.
program=$(basename "$0")
hops=${FAKE_REACH_HOPS:-0}

log() {
  if [ -n "${FAKE_REACH_LOG:-}" ]; then echo "$program $1 $$" >>"$FAKE_REACH_LOG"; fi
}

# A caller's first call on a device asks hello before anything else (link/exec.ts). A scripted
# reach answers it by running the far home's own skill, the revision the test simulated, so the
# probe never reads an answer scripted for the call that follows.
is_hello() {
  case "$1" in
  *" sh 'hello'") return 0 ;;
  *" sh hello") return 0 ;;
  esac
  return 1
}

dead() {
  if [ "$hops" -ge "${FAKE_REACH_MAX_HOPS:-4}" ]; then
    echo "connect to host: too many hops" >&2
    exit 255
  fi
  if [ -n "${FAKE_REACH_FAIL:-}" ]; then
    echo "connect to host: timed out" >&2
    exit "$FAKE_REACH_FAIL"
  fi
}

fail() {
  dead
  if [ -n "${FAKE_REACH_OUTPUT:-}" ]; then
    echo "$FAKE_REACH_OUTPUT"
    exit 0
  fi
}

drop() {
  if [ -n "${FAKE_REACH_DROP:-}" ] && [ ! -e "$FAKE_REACH_DROP" ]; then
    : >"$FAKE_REACH_DROP"
    exit 255
  fi
}

# A cut stream runs on the device until its first line, which still arrives, so the far end has
# started and answered before the link goes.
cut_stream() {
  remote
  fifo="$FAKE_REACH_CUT.fifo"
  mkfifo "$fifo"
  sh -c "$1" >"$fifo" &
  IFS= read -r line <"$fifo"
  printf '%s\n' "$line"
  : >"$FAKE_REACH_CUT"
  bun "$(dirname "$(realpath "$0")")/safe-signal.ts" "$!" SIGTERM
  rm -f "$fifo"
  exit 255
}

cut_poll() {
  if [ -n "${FAKE_REACH_CUT:-}" ] && [ ! -e "$FAKE_REACH_CUT" ]; then
    if [ -e "$FAKE_REACH_CUT.answered" ]; then
      : >"$FAKE_REACH_CUT"
      exit 255
    fi
    : >"$FAKE_REACH_CUT.answered"
  fi
}

clean_env() {
  if [ "${FAKE_HC_CLEAN_ENV:-}" != 1 ]; then return; fi
  for name in $(env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p'); do
    case "$name" in
    PATH | HOME | FAKE_* | HARNESS_KIT_* | HARNESS_FAKE_* | FAP_DRIVERS_PATH | FAP_DRIVERS_PROC) ;;
    *) unset "$name" ;;
    esac
  done
}

remote() {
  clean_env
  unset PI_SESSION_ID PI_SESSION_FILE PI_SESSION_CWD FAP_DRIVERS_STATE FAP_DRIVERS_WORKSPACE
  unset FAP_DRIVERS_TRANSPORT FAP_DRIVERS_VIA FAP_DRIVERS_THREAD FAP_DRIVERS_MACHINE HC_TERMINAL_ID
  if [ -n "${FAKE_REMOTE_MACHINE:-}" ]; then
    FAP_DRIVERS_MACHINE=$FAKE_REMOTE_MACHINE
    export FAP_DRIVERS_MACHINE
  fi
  # The stand-in machine's own drivers folder, under the name a skill one release older reads too.
  if [ -n "${FAP_DRIVERS_PATH:-}" ]; then
    OMO_HARNESS_DRIVERS=$FAP_DRIVERS_PATH
    export OMO_HARNESS_DRIVERS
  fi
  # A remote shell does not inherit the caller's command-scoped Git configuration.
  unset GIT_CONFIG_COUNT
  HOME="$FAKE_REMOTE_HOME"
  FAKE_REACH_HOPS=$((hops + 1))
  export HOME FAKE_REACH_HOPS
  cd "$HOME" || exit 255
}

stream() {
  log stream
  fail
  drop
  if [ -n "${FAKE_REACH_CUT:-}" ] && [ ! -e "$FAKE_REACH_CUT" ]; then cut_stream "$1"; fi
  remote
  exec sh -c "$1"
}

if [ "$program" = ssh ]; then
  while [ "$1" = "-o" ]; do shift 2; done
  shift
  case " $* " in
  *" events "*) stream "$*" ;;
  *" link serve"*)
    log link
    dead
    remote
    exec sh -c "$*"
    ;;
  esac
  log call
  dead
  is_hello "$*" || fail
  remote
  exec sh -c "$*"
fi

case "$1" in
exec)
  while [ "$1" != "--" ]; do shift; done
  shift
  case " $* " in
  *" poll "*) log poll; fail; drop; cut_poll ;;
  *" poll-many "*) log batch; fail; drop; cut_poll ;;
  *) log call; dead; is_hello "$*" || fail ;;
  esac
  remote
  exec "$@"
  ;;
run)
  case " $* " in
  *" --bg "*)
    while [ "$1" != "--" ]; do shift; done
    shift
    if [ -n "${FAKE_HC_BG_FAIL:-}" ] && [ -e "$FAKE_HC_BG_FAIL" ]; then
      echo "hc: could not start a terminal" >&2
      exit 1
    fi
    log terminal
    record=${HARNESS_KIT_RECORD:-}
    clean_env
    if [ -n "${FAKE_HC_BG_PRELOAD:-}" ]; then
      BUN_OPTIONS="--preload $FAKE_HC_BG_PRELOAD"
      export BUN_OPTIONS
    fi
    if [ -z "$record" ]; then
      nohup "$@" >/dev/null 2>&1 &
      exit 0
    fi
    # The detached process publishes its own PID before becoming the runner. A failed publish
    # closes the acknowledgement pipe without starting anything. The rig retires the directory
    # before reading it; a publisher that lost that race no longer sees its record at this path.
    ack=$(
      nohup sh -c '
        rec="$1/$$.pid"
        shift
        started=$(LC_ALL=C ps -o lstart= -p "$$") || started=
        printf "%s\n" "$started" >"$rec.tmp" &&
          mv "$rec.tmp" "$rec" &&
          [ -f "$rec" ] &&
          printf "recorded\n" || exit 1
        exec "$@" >/dev/null 2>&1
      ' sh "$record.terminals" "$@" </dev/null &
    )
    [ "$ack" = recorded ]
    exit $?
    ;;
  esac
  # A real `hc run` waits like a shell and prints what the command wrote only once it has
  # exited, so nothing arrives while it runs.
  for line; do :; done
  out=$(stream "$line")
  code=$?
  [ -z "$out" ] || printf '%s\n' "$out"
  exit "$code"
  ;;
machine)
  log roster
  fail
  machines=${FAKE_HC_MACHINES:-}
  [ -n "$machines" ] || machines='{"machines":[]}'
  echo "$machines"
  ;;
*)
  echo "fake hc: unknown command $1" >&2
  exit 2
  ;;
esac
