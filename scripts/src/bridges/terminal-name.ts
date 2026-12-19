// A terminal name is 1-32 of a-z 0-9 - _, and names the same terminal on every reconnect, so the
// bridge finds the agent again and thread_close can end it.
export const terminalName = (thread: string): string =>
  `fap-${thread
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/g, "")
    .slice(-27)}`;
