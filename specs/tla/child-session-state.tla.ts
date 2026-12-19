// A child session and its parent can both announce the same boundary.
// The first snapshot can create the child record (and its origin) while idle,
// before the first turn. Resuming reuses that record.
let active = false;
let open = false;
let began = 0;
let results = 0;
let reported = "idle";
let outcome = "";
let overwritten = false;
// A cancellable descendant may outlive an idle parent, but not a root interrupt.
let descendant = false;
export function spawn() {
  if (open) descendant = true;
}
export function childIdle() {
  active = false;
  if (!open) return;
  open = false;
  reported = "idle";
  outcome = "success";
  results += 1;
}
export function parentSnapshot() {
  active = false;
  if (!open) return;
  open = false;
  reported = "idle";
  outcome = "success";
  results += 1;
}
export function interrupt() {
  descendant = false;
  if (!open) return;
  if (!active) overwritten = true;
  active = false;
  open = false;
  outcome = "canceled";
  reported = "cancelled";
  results += 1;
}
export function resume() {
  if (active || began === 2) return;
  active = true;
  reported = "running";
  outcome = "";
  if (!open) {
    open = true;
    began += 1;
  }
}
export const synchronized = () => active === open && active === (reported === "running");
export const balanced = () => open ? began === results + 1 : began === results;
export const preserved = () => !overwritten && (reported !== "idle" || began === 0 || outcome === "success");
export const interruptedTree = () => outcome !== "canceled" || !descendant;
