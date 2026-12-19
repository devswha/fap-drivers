// A watcher or a sender can start the observed turn. Both must see the same
// gate, and the missed turn must complete before the first successful dial.
let phase = "down";
let gateInSnapshot = false;
let held = false;
let replayed = false;
export function completeMissed() {
  if (phase === "down") phase = "missed";
}
export function startFromSnapshot() {
  if (phase !== "missed") return;
  held = gateInSnapshot;
  phase = "started";
}
export function startFromSender() {
  if (phase !== "missed") return;
  held = true;
  phase = "started";
}
export function redial() {
  if (phase !== "started" || !held) return;
  replayed = true;
  phase = "caughtUp";
}
export function release() {
  if (phase !== "caughtUp") return;
  held = false;
  phase = "done";
}
export const noLostBarrier = () => phase !== "started" || held;
export const replayBeforeRelease = () => phase !== "done" || replayed;
