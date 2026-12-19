// A turn and a steer race the close transition. The sender first validates the
// address, then publishes a slot. A later cancellation cannot erase a receipt.
let lifecycle = "open";
let turn = "new";
let steer = "new";
let atClose = 0;
let published = 0;
let lease = "free";

export function validateTurn() {
  if (turn === "new" && lifecycle === "open") turn = "ready";
}
export function validateSteer() {
  if (steer === "new" && lifecycle === "open") steer = "ready";
}
export function reserveTurn() {
  if (turn !== "ready" || lease !== "free") return;
  if (lifecycle !== "open") {
    turn = "refused";
    return;
  }
  lease = "turn";
  turn = "reserved";
}
export function publishTurn() {
  if (turn !== "reserved") return;
  lease = "free";
  turn = "published";
  published++;
}
export function reserveSteer() {
  if (steer !== "ready" || lease !== "free") return;
  if (lifecycle !== "open") {
    steer = "refused";
    return;
  }
  lease = "steer";
  steer = "reserved";
}
export function publishSteer() {
  if (steer !== "reserved") return;
  lease = "free";
  steer = "published";
  published++;
}
export function beginClose() {
  if (lease !== "free" || lifecycle !== "open") return;
  lifecycle = "closing";
  atClose = published;
}
export function finishClose() {
  if (lifecycle === "closing") lifecycle = "closed";
}
export const noLateSlot = () => lifecycle === "open" || atClose === published;
