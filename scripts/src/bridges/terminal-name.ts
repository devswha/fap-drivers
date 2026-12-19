// A terminal name is 1-32 of a-z 0-9 - _, and the thread keeps this display name across
// reconnects. Only the creation receipt and matching labels identify the terminal.
export const terminalName = (thread: string): string =>
  `fap-${thread
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/g, "")
    .slice(-27)}`;
