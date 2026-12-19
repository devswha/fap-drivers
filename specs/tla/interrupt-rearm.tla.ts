// A driver-owned interrupt was declined or its outcome was uncertain.
// The host can retry as soon as it observes the nonterminal answer.
let runner = "answering";
let marker = "first";
let signal = "aborted";
let caller = "waiting";
export function publish() {
  if (runner !== "answering") return;
  runner = "published";
  caller = "answered";
}
export function remove() {
  if (runner !== "published") return;
  marker = "none";
  runner = "removed";
}
export function rearm() {
  if (runner !== "removed") return;
  signal = "fresh";
  runner = "ready";
}
export function retry() {
  if (caller !== "answered") return;
  marker = "second";
  caller = "retried";
}
export function observe() {
  if (signal === "fresh" && marker === "second") signal = "second";
}
export const retrySurvives = () => caller !== "retried" || marker === "second";
export const distinctSignal = () => caller !== "retried" || signal !== "second" || runner === "ready";
