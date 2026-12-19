// A child writes a reply, exits and closes both pipes. Delivery of its final
// stdout frame may lag behind both exit notification and stderr EOF.
let exited = false;
let diagnostics = false;
let drained = false;
let hasReply = true;
let pending = true;
let answer = "waiting";
let closed = false;

export function omitReply() {
  if (!drained && !exited) hasReply = false;
}
export function exit() {
  exited = true;
}
export function stderrEnd() {
  diagnostics = true;
}
export function stdoutEnd() {
  if (drained) return;
  drained = true;
  if (pending && hasReply) {
    answer = "reply";
    pending = false;
  }
}
export function close() {
  if (!exited || !diagnostics || !drained || closed) return;
  closed = true;
  if (pending) answer = "rejected";
  pending = false;
}
export const lastReplyWins = () => !closed || !hasReply || answer === "reply";
export const missingReplyRejected = () => !closed || hasReply || answer === "rejected";
