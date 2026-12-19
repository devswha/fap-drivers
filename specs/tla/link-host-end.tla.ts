// A host with a subscription and an accepted call receives a terminal frame.
let host = "reading";
let feed = "active";
let call = "pending";
let reply = "none";
let pipe = "open";
let reader = "live";
export function closeFrame() {
  if (host !== "reading") return;
  reply = "pending";
  host = "draining";
  feed = "stopping";
}
export function invalidFrame() {
  if (host !== "reading") return;
  host = "draining";
  feed = "stopping";
}
export function finishCall() {
  if (call === "pending") call = "sent";
}
export function acknowledge() {
  if (reply === "pending") reply = "sent";
}
export function finishFeed() {
  if (feed === "stopping") feed = "stopped";
}
const drained = () => feed === "stopped" && call === "sent" && reply !== "pending";
export function closePipe() {
  if (host !== "draining" || !drained()) return;
  pipe = "closed";
  reader = "returning";
  host = "joining";
}
export function observeEof() {
  if (reader !== "returning" || pipe !== "closed") return;
  reader = "done";
  host = "finished";
}
export function cleanupError() {
  if (reader !== "returning") return;
  reader = "failed";
  host = "failed";
}
export const noCycle = () => reader !== "returning" || pipe === "closed";
export const noLostReply = () => pipe === "open" || drained();
export const joined = () => host !== "finished" || reader === "done";
export const reported = () => reader !== "failed" || host === "failed";
