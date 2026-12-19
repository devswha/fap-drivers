// Every command of the command line, by the name it is typed as. Each loads only when it runs or
// when the usage text is printed, so a call starts no module it does not use.
export const COMMANDS = {
  acp: () => import("./commands/acp.ts"),
  call: () => import("./commands/call.ts"),
  "call-forwarded": () => import("./commands/call-forwarded.ts"),
  devices: () => import("./commands/devices.ts"),
  events: () => import("./commands/events.ts"),
  fleet: () => import("./commands/fleet.ts"),
  forward: () => import("./commands/forward.ts"),
  harnesses: () => import("./commands/harnesses.ts"),
  install: () => import("./commands/install.ts"),
  lane: () => import("./commands/lane.ts"),
  link: () => import("./commands/link.ts"),
  mcp: () => import("./commands/mcp.ts"),
  models: () => import("./commands/models.ts"),
  poll: () => import("./commands/poll.ts"),
  serve: () => import("./commands/serve.ts"),
  stream: () => import("./commands/stream.ts"),
  thread: () => import("./commands/thread.ts"),
  watch: () => import("./commands/watch.ts"),
  writes: () => import("./commands/writes.ts"),
} as const;

export type CommandName = keyof typeof COMMANDS;
