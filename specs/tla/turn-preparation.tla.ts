let phase = "start";
let armed = false;
let listening = false;
export function arm() {
  if (phase !== "start") return;
  armed = true;
  phase = "binding";
}
export function bind() {
  if (phase !== "binding") return;
  listening = true;
  phase = "preparing";
}
export function preparationFailure() {
  if (phase === "binding" || phase === "preparing") phase = "teardown";
}
export function dispatch() {
  if (phase === "preparing") phase = "running";
}
export function finish() {
  if (phase === "running") phase = "teardown";
}
export function disarm() {
  if (phase !== "teardown") return;
  armed = false;
  phase = "closing";
}
export function close() {
  if (phase !== "closing") return;
  listening = false;
  phase = "ended";
}
export const noLeak = () => phase !== "ended" || (!armed && !listening);
export const readyOnDispatch = () => phase !== "running" || (armed && listening);
