// A child writes a reply, exits and closes both pipes. Delivery of its final
// stdout frame may lag behind both exit notification and stderr EOF.
let exited = false;
let diagnostics = false;
let drained = false;
let pending = true;
let answer = "waiting";
let closed = false;

export function exit() {
  exited = true;
}
export function stderrEnd() {
  diagnostics = true;
}
export function stdoutEnd() {
  if (drained) return;
  drained = true;
  if (pending) answer = "reply";
  pending = false;
}
export function close() {
  if (!exited || !diagnostics || closed) return;
  closed = true;
  if (pending) answer = "rejected";
  pending = false;
}
export const lastReplyWins = () => !closed || answer === "reply";
