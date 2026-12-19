// A turn and a steer race the close transition. The sender first validates the
// address, then publishes a slot. A later cancellation cannot erase a receipt.
let lifecycle = "open";
let turn = "new";
let steer = "new";
let atClose = 0;
let published = 0;

export function validateTurn() {
  if (turn === "new" && lifecycle === "open") turn = "ready";
}
export function validateSteer() {
  if (steer === "new" && lifecycle === "open") steer = "ready";
}
export function publishTurn() {
  if (turn !== "ready") return;
  turn = "published";
  published++;
}
export function publishSteer() {
  if (steer !== "ready") return;
  steer = "published";
  published++;
}
export function beginClose() {
  if (lifecycle !== "open") return;
  lifecycle = "closing";
  atClose = published;
}
export function finishClose() {
  if (lifecycle === "closing") lifecycle = "closed";
}
export const noLateSlot = () => lifecycle === "open" || atClose === published;
