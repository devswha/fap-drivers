// A shared session can carry another call across cancellation and redial.
let write = "inflight";
let pending = true;
let listening = true;
let feed = "opening";
let timer = "none";
let sibling = "waiting";
let pipe = "open";
export function written() {
  if (write !== "inflight") return;
  write = "sent";
  if (pending) timer = "armed";
}
export function rejected() {
  if (write !== "inflight") return;
  write = "failed";
  pending = false;
  listening = false;
  if (feed === "opening") feed = "lost";
}
export function acknowledge() {
  if (!pending || write !== "sent") return;
  pending = false;
  feed = "active";
}
export function cancel() {
  if (feed !== "opening" && feed !== "active") return;
  feed = "cancelled";
  listening = false;
  pending = false;
}
export function due() {
  if (timer === "armed") timer = "queued";
}
export function timeout() {
  if (timer !== "queued") return;
  timer = "done";
  if (!pending) return;
  pipe = "closed";
  feed = "lost";
  listening = false;
  pending = false;
  if (sibling === "waiting") sibling = "lost";
}
export function redial() {
  if (feed === "lost") feed = "replaced";
}
export function answerSibling() {
  if (sibling === "waiting") sibling = "answered";
}
export const released = () => feed === "opening" || feed === "active" || (!pending && !listening);
export const isolated = () => feed !== "cancelled" || (pipe === "open" && sibling !== "lost");
export const established = () => feed !== "active" || (listening && pipe === "open");
