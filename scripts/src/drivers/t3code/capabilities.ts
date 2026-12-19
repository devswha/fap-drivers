import type { Capabilities } from "../../driver-kit/capabilities.ts";

// What the t3code surface promises, each for its reason (references/harnesses.md says the same).
export const t3Capabilities: Capabilities = {
  // t3_thread_send mode steer reaches the running turn; T3 says whether it took it.
  steer: true,
  // The T3 thread is the session: every later turn is a send to it.
  resume: true,
  // t3_thread_transfer fork copies a thread into a new one with the same setup.
  fork: true,
  // outputSchema on the launch or send, read back as `output` from t3_thread_wait.
  structured_output: "native",
  // T3 reports no token counts to an MCP client.
  usage: "none",
  // Each maps to a runtime mode; a create is cut to the provider's modes and the sign-in's ceiling.
  presets: ["full-access", "auto", "accept-edits", "read-only"],
  // A level is the model's own option holding that value; a create is refused where it has none.
  reasoning: ["minimal", "low", "medium", "high", "xhigh", "max"],
  // T3 runs each provider with that provider's own skills and memory on this machine.
  handover: "native",
  // T3 lists at most eight models of a large catalog, so names are checked at create by search.
  models: "free",
  placement: "local",
  account: true,
  // The bridge sets a changed model or level on the T3 thread before the next send.
  live_reconfigure: true,
};
