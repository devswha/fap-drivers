// Two ordered slots, one runner. Claim and runner loss can interleave with
// sampling and later formatting the same fleet row.
let claim = 0;
let live = true;
let sampled = false;
let running = 0;
let oldest = 0;
let current = 0;
let rendered = false;
let usesClaim = false;
export function claimFirst() {
  if (live && claim === 0) claim = 1;
}
export function claimSecond() {
  if (live && claim === 0) claim = 2;
}
export function runnerLost() {
  live = false;
}
export function sample() {
  if (sampled) return;
  sampled = true;
  running = live ? claim : 0;
  oldest = claim === 1 ? 2 : 1;
  current = running !== 0 ? running : oldest;
}
export function render() {
  if (!sampled || rendered) return;
  rendered = true;
  usesClaim = running !== 0 && claim === current;
}
export const coherent = () => !rendered || usesClaim === (running !== 0);
export const priority = () => running === 0 || current === running;
export const fallback = () => running !== 0 || current === oldest;
