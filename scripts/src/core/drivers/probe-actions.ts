// What a caller does about a failed probe, chosen by what the agent said (code-yeongyu/fap-drivers#8). The agent's own
// words go to `probe_error`; `next_action` is always an instruction, never the symptom.

const REFRESH = "then call harnesses({ refresh: true })";

const ACTIONS: readonly { readonly said: RegExp; readonly action: string }[] = [
  {
    // OpenCode's database belongs to the person's own OpenCode; it is never repaired from here.
    said: /Database is not empty and has no session table/i,
    action: `Leave OpenCode's own database alone and give the agent a fresh data folder, the same one on every call: set XDG_DATA_HOME to a new empty folder and OPENCODE_DB=opencode.db in the spec's env, ${REFRESH}.`,
  },
];

/** The instruction for a probe that failed with `said`, colour codes already removed. */
export const probeAction = (said: string): string =>
  ACTIONS.find((entry) => entry.said.test(said))?.action ??
  `Fix what probe_error names (the agent's own error), ${REFRESH}.`;
