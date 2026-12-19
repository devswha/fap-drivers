// A two-slot window covers exact fit, overflow and repeated eviction.
let depth = 0;
let retained = 0;
let truncated = false;
let inherited = false;
let directParent = -1;
export function loadPartial() {
  if (depth !== 0 || inherited) return;
  inherited = true;
  truncated = true;
}
export function announceChild() {
  if (depth === 4) return;
  directParent = depth;
  depth += 1;
  if (retained === 2) truncated = true;
  else retained += 1;
}
export function createThread() {
  if (depth === 4) return;
  directParent = depth;
  depth += 1;
  truncated = truncated || retained === 2;
  if (retained < 2) retained += 1;
}
export const bounded = () => depth > 2 ? retained === 2 : retained === depth;
export const faithful = () => truncated === (inherited || depth > 2);
export const linked = () => directParent === depth - 1;
