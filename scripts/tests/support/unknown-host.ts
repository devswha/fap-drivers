import type { Reach } from "./reach.ts";

/**
 * A PATH whose ssh cannot resolve the host `name` and fails for it as ssh does, with exit 255,
 * while every other host is reached through the rig's stand-in as before.
 */
export const unknownHost = (reach: Reach, name: string): string =>
  reach.program(
    "ssh",
    [
      'host() { while [ "$1" = -o ]; do shift 2; done; printf %s "$1"; }',
      `if [ "$(host "$@")" = '${name}' ]; then`,
      `  echo "ssh: Could not resolve hostname ${name}: Name or service not known" >&2`,
      "  exit 255",
      "fi",
      // This program's folder leads PATH; past it, ssh is the rig's stand-in.
      'PATH="${PATH#*:}"',
      "export PATH",
      'exec ssh "$@"',
    ].join("\n"),
  );
