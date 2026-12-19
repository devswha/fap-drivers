// Two independent ready files, each published by atomic rename before its watcher fires.
let first = "waiting";
let second = "waiting";
let clientA = "";
let clientB = "";
let lastPublished = "";
export function publishA() {
  if (first !== "waiting") return;
  first = "file";
  lastPublished = "A";
}
export function publishB() {
  if (second !== "waiting") return;
  second = "file";
  lastPublished = "B";
}
export function bindA() {
  if (first !== "file") return;
  clientA = "A";
  first = "ready";
}
export function bindB() {
  if (second !== "file") return;
  clientB = "B";
  second = "ready";
}
export function failA() {
  if (first === "file" || first === "waiting") first = "failed";
}
export function failB() {
  if (second === "file" || second === "waiting") second = "failed";
}
export const isolatedA = () => first === "ready" ? clientA === "A" : clientA === "";
export const isolatedB = () => second === "ready" ? clientB === "B" : clientB === "";
export const publication = () => lastPublished !== "" || (clientA === "" && clientB === "");
