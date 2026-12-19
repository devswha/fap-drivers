// Admission precedes dispatch. Once dispatched, a cut belongs to the running turn.
let phase = "probing";
let cutBeforeSend = false;
let sent = false;
export function interrupt() {
  if (phase !== "probing" && phase !== "allowed") return;
  cutBeforeSend = true;
  phase = "interrupted";
}
export function allow() {
  if (phase === "probing") phase = "allowed";
}
export function refuse() {
  if (phase === "probing") phase = "refused";
}
export function dispatch() {
  if (phase !== "allowed") return;
  sent = true;
  phase = "running";
}
export const noLatePrompt = () => !cutBeforeSend || !sent;
export const cutWins = () => !cutBeforeSend || phase === "interrupted";
