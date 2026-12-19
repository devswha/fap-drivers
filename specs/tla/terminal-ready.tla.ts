// Startup wait and leftover recovery both lead to a fresh status observation.
// A dialog may resolve to a non-input state. Only an interactive bridge can
// announce ready with a pending dialog, and it still holds the prompt.
let phase = "readingHello";
let interactive = false;
let state = "missing";
let ready = false;
let sent = false;
export function helloNewline() {
  if (phase === "readingHello") phase = "start";
}
export function launch() {
  if (phase === "start") phase = "observe";
}
export function openInteractive() {
  if (phase !== "start") return;
  interactive = true;
  phase = "observe";
}
function observe(value: string) {
  if (phase !== "observe" && phase !== "grace" && phase !== "dialog") return;
  state = value;
  phase = ready ? "prompt" : "check";
}
export function busy() {
  observe("working");
}
export function fail() {
  observe("error");
}
export function idle() {
  observe("idle");
}
export function done() {
  observe("done");
}
export function blocked() {
  observe("blocked");
}
export function unknown() {
  observe("unknown");
}
export function check() {
  if (phase !== "check") return;
  if (!interactive && state === "blocked") {
    phase = "grace";
    return;
  }
  ready =
    state === "idle" ||
    state === "done" ||
    (interactive && state === "blocked");
  phase = ready ? (interactive ? "dialog" : "prompt") : "refused";
}
export function submit() {
  if (phase !== "prompt") return;
  sent = !interactive || state === "idle" || state === "done";
  phase = sent ? "running" : "end";
}
let lost = false;
export function processLost() {
  if (phase !== "running") return;
  lost = true;
  phase = "end";
}
export const handshake = () =>
  !ready || interactive || state === "idle" || state === "done";
export const admission = () =>
  !sent || (ready && (state === "idle" || state === "done"));
export const available = () =>
  phase !== "refused" || (state !== "idle" && state !== "done");
export const completeHello = () =>
  phase !== "readingHello" || (!ready && !sent);
export const lossAfterAdmission = () => !lost || (ready && sent);
