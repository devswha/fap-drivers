// A first-turn wrapper renders a text fallback; ACP selects blocks when present.
let pending = true;
let text = false;
let blocks = false;
let phase = "idle";
let mismatch = false;
export function prepare() {
  if (phase !== "idle") return;
  text = pending;
  blocks = pending;
  phase = "prepared";
}
export function sendText() {
  if (phase !== "prepared") return;
  mismatch = text !== pending;
  phase = "sent";
}
export function sendBlocks() {
  if (phase !== "prepared") return;
  mismatch = blocks !== pending;
  phase = "sent";
}
// A prompt ACK from the terminal bridge is not a receipt for typing it.
export function heldByBridge() {
  if (phase !== "sent") return;
  phase = "idle";
  if (pending !== text) mismatch = true;
}
export function accept() {
  if (phase !== "sent") return;
  pending = false;
  phase = "idle";
}
export function refuse() {
  if (phase === "sent") phase = "idle";
}
export function loseSession() {
  if (phase !== "idle") return;
  pending = true;
}
export const sameContextOnWire = () => !mismatch;
