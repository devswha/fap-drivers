// A queued SDK control races child state changes and parent interruption.
let active = true;
let offered = true;
let ended = false;
let posted = false;
let sent = 0;
let invalid = false;
// A leaf can only be targeted through its direct parent. A control addressed
// to the root for that same leaf must not occupy the runner's inbox.
let misdirected = false;
export function wrongParent() {
  if (posted) return;
  misdirected = true;
}
export function post() {
  misdirected = false;
  posted = true;
}
export function explicit() {
  if (!posted) return;
  posted = false;
  if (!active || !offered) return;
  if (ended || !offered) invalid = true;
  active = false;
  sent += 1;
}
export function interrupt() {
  if (!active || !offered) return;
  if (ended || !offered) invalid = true;
  active = false;
  sent += 1;
}
export function terminal() {
  active = false;
  ended = true;
}
export function running() {
  active = true;
  ended = false;
  sent = 0;
}
export function withdraw() {
  offered = false;
}
export function restoreOffer() {
  offered = true;
}
export const atMostOnce = () => sent <= 1;
export const authorized = () => !invalid;
export const claim = () => !active || (!ended && sent === 0);
export const directOnly = () => !misdirected || !posted;
