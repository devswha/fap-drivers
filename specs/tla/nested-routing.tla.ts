// ACP wire -> runner registry -> event logs -> controls. 0 root, 1 child, 2 leaf.
let announced = false;
let registered = false;
let parentOpen = true;
let leafOpen = false;
let outputAt = -1;
let stateAt = -1;
let waiting = false;
let answeredAt = -1;
let lostSettlement = false;
export function announce() {
  if (announced || !parentOpen) return;
  announced = true;
  registered = true;
  leafOpen = true;
  stateAt = 1;
}
export function message() {
  if (!announced || !leafOpen) return;
  outputAt = registered ? 2 : 0;
}
export function permission() {
  if (!leafOpen || answeredAt !== -1) return;
  waiting = true;
  stateAt = registered ? 1 : 0;
}
export function resolve() {
  if (!waiting || !leafOpen) return;
  waiting = false;
  answeredAt = 0;
}
export function finish() {
  if (!leafOpen || waiting) return;
  leafOpen = false;
  stateAt = registered ? 1 : 0;
}
export function interrupt() {
  if (leafOpen) {
    if (!parentOpen) lostSettlement = true;
    leafOpen = false;
    stateAt = registered ? 1 : 0;
  }
  parentOpen = false;
  waiting = false;
}
export const localOutput = () => outputAt === -1 || outputAt === 2;
export const localStatus = () => !announced || stateAt === 1;
export const sharedRunner = () => answeredAt === -1 || answeredAt === 0;
export const ordered = () => !lostSettlement && (parentOpen || !leafOpen);
