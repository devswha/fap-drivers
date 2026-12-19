// Bytes remaining after a fixed heading. A memory cut needs three more bytes;
// an omitted-skill notice needs two, including the final line separator.
let mode = "memory";
let phase = "select";
let bytes = 0;
let lines = 0;
export function memory() {
  if (phase === "select") phase = "writing";
}
export function skills() {
  if (phase !== "select") return;
  mode = "skills";
  phase = "writing";
}
const reserved = () => mode === "memory" ? 0 : 1;
const append = (cost: number) => {
  if (phase !== "writing" || bytes + cost + reserved() >= 10) return;
  bytes += cost;
  lines++;
};
export function shortLine() { append(2); }
export function longLine() { append(3); }
export function truncate() {
  if (phase !== "writing") return;
  bytes += mode === "memory" ? 3 : 2;
  phase = "done";
}
export const fits = () => phase !== "done" || bytes < 10;
export const completeLines = () => bytes >= 2 * lines;
