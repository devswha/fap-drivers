// Two contenders for the same record. Each can acquire once. A stale observation
// retries the entire sequence/otherWriters check, not just the SQLite insert.
let epoch = 0;
let a = "ready";
let b = "ready";
let seenA = -1;
let seenB = -1;

export function observeA() {
  if (a !== "ready" || b === "held") return;
  seenA = epoch;
  a = "checked";
}
export function observeB() {
  if (b !== "ready" || a === "held") return;
  seenB = epoch;
  b = "checked";
}
export function enrollA() {
  if (a !== "checked") return;
  if (seenA !== epoch) {
    a = "ready";
    return;
  }
  a = "held";
  epoch++;
}
export function enrollB() {
  if (b !== "checked") return;
  if (seenB !== epoch) {
    b = "ready";
    return;
  }
  b = "held";
  epoch++;
}
export function releaseA() {
  if (a !== "held") return;
  a = "done";
  epoch++;
}
export function releaseB() {
  if (b !== "held") return;
  b = "done";
  epoch++;
}
export const oneWriter = () => a !== "held" || b !== "held";
export const freshA = () => a !== "held" || seenA + 1 === epoch;
export const freshB = () => b !== "held" || seenB + 1 === epoch;
