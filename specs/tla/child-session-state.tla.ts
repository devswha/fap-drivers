// A child session and its parent can both announce the same boundary.
let active = true;
let open = true;
let began = 1;
let results = 0;
let reported = "running";
let outcome = "";
let overwritten = false;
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
export const preserved = () => !overwritten && (reported !== "idle" || outcome === "success");
