// A writer counts all complete lines. The RPC reader only delivers frames.
// A flush may arrive before or after the reader consumes the last line.
let last = "none";
let read = false;
let delivered = false;
let barrier = "new";

export function writeFrame() {
  if (last === "none") last = "frame";
}
export function writeDiagnostic() {
  if (last === "none") last = "diagnostic";
}
export function flush() {
  if (barrier !== "new" || last === "none") return;
  barrier = read ? "done" : "waiting";
}
export function consume() {
  if (read || last === "none") return;
  read = true;
  if (last !== "frame") return;
  delivered = true;
  if (barrier === "waiting") barrier = "done";
}
export const noStrandedFlush = () => !read || barrier !== "waiting";
export const deliveryBeforeFinish = () => barrier !== "done" || (read && (last !== "frame" || delivered));
export const onlyFrames = () => !delivered || last === "frame";
