export const view = {
  thread: "01a21400-0000-7000-8000-0000000000a1",
  name: "one",
  harness: "fixture",
  status: "idle",
  cwd: ".",
  model: "m",
  permission_preset: "auto",
  handed_skills: 0,
  memory_dirs: [],
  turns: 0,
  queued: 0,
  created_at: "then",
  updated_at: "now",
};
export const sent = {
  thread: view.thread,
  turn_id: "t0001",
  result_path: "result",
  events_path: "events",
  watch_command: "watch",
  delivery: "new_turn",
};
export const confirmed = {
  create: { thread: view },
  fork: { thread: view },
  send: sent,
  steer: { ...sent, delivery: "steer" },
  interrupt: { thread: view.thread, interrupted: true, turn_id: "t0001" },
  close: { thread: view.thread, closed: true, reason: "closed" },
  rename: { thread: { ...view, name: "after" } },
  set_model: { thread: { ...view, model: "new" } },
  set_reasoning: { thread: { ...view, reasoning: "high" } },
};
