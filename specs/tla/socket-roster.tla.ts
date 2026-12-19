// One socket per read. An EOF or invalid envelope is an unavailable roster,
// not evidence that the reach has no machines. A retry must forget that error.
let phase = "connecting";
export function connected() {
  if (phase === "connecting") phase = "reading";
}
let reply = "none";
let error = false;
let rows = 0;
let retried = false;
export function eof() {
  if (phase !== "reading") return;
  phase = "decoded";
  reply = "closed";
  error = true;
}
export function malformed() {
  if (phase !== "reading") return;
  phase = "decoded";
  reply = "invalid";
  error = true;
}
// A command response with empty streams is not a valid empty roster.
export function execResult() {
  if (phase !== "reading") return;
  phase = "decoded";
  reply = "command";
  error = true;
}
export function empty() {
  if (phase !== "reading") return;
  phase = "decoded";
  reply = "empty";
}
export function populated() {
  if (phase !== "reading") return;
  phase = "decoded";
  reply = "valid";
  rows = 1;
}
export function publish() {
  if (phase !== "decoded") return;
  phase = "published";
}
export function retry() {
  if (phase !== "published" || retried) return;
  retried = true;
  phase = "connecting";
  reply = "none";
  error = false;
  rows = 0;
}
export const available = () =>
  phase !== "published" ||
  error === (reply === "closed" || reply === "invalid" || reply === "command");
export const accurate = () => phase !== "published" || (rows === 1) === (reply === "valid");
