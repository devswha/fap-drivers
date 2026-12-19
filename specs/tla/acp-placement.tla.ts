// One missing component. A concurrent creator may publish it between the
// canonical path lookup and the metadata probe. Only a confirmed absence
// lets the resolver append this component to the resolved parent.
let phase = "lookup";
let present = false;
let observed = "none";
let outcome = "none";
export function lookupMissing() {
  if (phase === "lookup") phase = "probe";
}
export function create() {
  if (phase === "probe") present = true;
}
export function inspect() {
  if (phase !== "probe") return;
  observed = present ? "entry" : "absent";
  phase = present ? "refuse" : "parent";
}
export function ioFailure() {
  if (phase !== "probe") return;
  observed = "io";
  phase = "refuse";
}
export function unexpected() {
  if (phase !== "probe") return;
  observed = "exception";
  phase = "throw";
}
export function publish() {
  if (phase === "parent") outcome = "missing";
  else if (phase === "refuse") outcome = "refused";
  else if (phase === "throw") outcome = "exception";
  else return;
  phase = "finished";
}
export const confirmed = () => outcome !== "missing" || observed === "absent";
export const propagated = () =>
  phase !== "finished" ||
  (observed === "exception") === (outcome === "exception");
export const available = () =>
  phase !== "finished" || observed !== "absent" || outcome === "missing";
