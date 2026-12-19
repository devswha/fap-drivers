// Ten bytes remain after the fixed heading. Line costs include newlines. The
// last retained line can be either size: we abstract away their order.
let phase = "select";
let notice = 0;
let bytes = 0;
let short = 0;
let long = 0;
let omitted = 0;
export function memory() {
  if (phase !== "select") return;
  notice = 3;
  phase = "writing";
}
export function skills() {
  if (phase !== "select") return;
  notice = 2;
  phase = "writing";
}
const append = (cost: number) => {
  if (phase !== "writing") return;
  if (bytes + cost >= 10) {
    omitted = 1;
    phase = "cut";
    return;
  }
  bytes += cost;
  if (cost === 2) short++;
  else long++;
};
export function shortLine() { append(2); }
export function longLine() { append(3); }
export function finishWhole() {
  if (phase === "writing") phase = "done";
}
export function dropShort() {
  if (phase !== "cut" || bytes + notice < 10 || short === 0) return;
  short--;
  bytes -= 2;
  omitted++;
}
export function dropLong() {
  if (phase !== "cut" || bytes + notice < 10 || long === 0) return;
  long--;
  bytes -= 3;
  omitted++;
}
export function truncate() {
  if (phase !== "cut" || bytes + notice >= 10) return;
  bytes += notice;
  phase = "done";
}
export const fits = () => bytes < 10;
export const completeLines = () =>
  bytes === short * 2 + long * 3 + (omitted > 0 && phase === "done" ? notice : 0);
