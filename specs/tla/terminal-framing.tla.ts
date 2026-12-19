// A valid prompt with one multibyte scalar. Count continuation bytes rather
// than their values: the only adversarial choice is where stdin reads end.
let left = -1;
let held = 0;
let carry = 0;
let decoded = 0;
let complete = false;
let sent = false;
let closed = false;
function lead(count: number) {
  if (closed || left !== -1) return;
  left = count;
  held = count;
}
export function twoBytes() {
  lead(1);
}
export function threeBytes() {
  lead(2);
}
export function fourBytes() {
  lead(3);
}
export function continuation() {
  if (closed || left <= 0) return;
  if (carry > 0) {
    held = carry;
    carry = 0;
  }
  left -= 1;
  if (held > 0) held -= 1;
  if (held === 0) decoded += 1;
}
// A streaming decoder retains its unfinished scalar across each cut.
export function endRead() {
  if (closed || held === 0) return;
  carry = held;
  held = 0;
}
export function newline() {
  if (!closed && left === 0) complete = true;
}
export function eof() {
  closed = true;
}
let completed = false;
export function terminalEnded() {
  if (sent) completed = true;
}
export function dispatch() {
  if (complete && !sent) sent = true;
}
export const exactText = () => !sent || (decoded === 1 && left === 0);
export const framed = () => !sent || complete;
export const completeBeforeOutcome = () => !completed || (sent && complete);
