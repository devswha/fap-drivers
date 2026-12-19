// Two outstanding permissions: JSON-RPC id 3 and id "3". A key collision
// would route the first withdrawal to the last registered controller.
let last = "none";
let requested = "none";
let stopped = "none";
let firstReply = "none";
let secondReply = "none";
function other(id: string) {
  return id === "number" ? "string" : "number";
}
export function numberLast() {
  if (last === "none") last = "number";
}
export function stringLast() {
  if (last === "none") last = "string";
}
function withdraw(id: string) {
  if (last === "none" || requested !== "none") return;
  requested = id;
  stopped = id;
}
export function cancelNumber() {
  withdraw("number");
}
export function cancelString() {
  withdraw("string");
}
export function cancelledReply() {
  if (stopped !== "none") firstReply = stopped;
}
export function answerRemaining() {
  if (stopped !== "none") secondReply = other(stopped);
}
export const targeted = () => firstReply === "none" || firstReply === requested;
export const independent = () =>
  secondReply === "none" || secondReply !== requested;
export const disjoint = () =>
  firstReply === "none" || firstReply !== secondReply;
