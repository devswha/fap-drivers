// A written request and an established stream share one reader. Its iterator
// may need transport EOF to finish returning, or throw instead of returning.
let reader = "starting";
let call = "none";
let stream = "none";
let iterator = "none";
let pipe = "open";
let route = "original";
let accepting = true;
let replaced = false;
export function start() {
  if (reader !== "starting") return;
  reader = "reading";
  iterator = "live";
  call = "written";
  stream = "listening";
}
export function failReader() {
  if (reader !== "starting" && reader !== "reading") return;
  reader = "ending";
  accepting = false;
  if (call === "written") call = "unanswered";
  if (stream === "listening") stream = "lost";
  if (iterator === "live") iterator = "returning";
  pipe = "closing";
}
export function returnFails() {
  if (iterator === "returning") iterator = "failed";
}
export function closePipe() {
  if (pipe === "closing") pipe = "closed";
}
export function returnAfterEof() {
  if (iterator === "returning" && pipe === "closed") iterator = "done";
}
export function reconnect() {
  if (accepting) return;
  replaced = true;
  route = "replacement";
}
export function release() {
  if (reader !== "ending" || pipe !== "closed" || iterator === "returning") return;
  reader = "gone";
  if (route === "original") route = "empty";
}
const ending = () => reader === "ending" || reader === "gone";
export const retired = () => !ending() || !accepting;
export const notified = () => !ending() || (call !== "written" && stream !== "listening");
export const noCycle = () => iterator !== "returning" || pipe !== "open";
export const joined = () => reader !== "gone" || (pipe === "closed" && iterator !== "returning");
export const fresh = () => !replaced || route === "replacement";
