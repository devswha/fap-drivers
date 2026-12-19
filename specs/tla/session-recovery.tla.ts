// An agent loses its session. A follow-up can be retracted before the next
// dispatch. An adopted session must never be silently replaced.
let session = "active";
let adopted = false;
let canceled = false;
let pending = false;
let notices = 0;
let header = false;

export function adopt() {
  if (session === "active") adopted = true;
}
export function lose() {
  if (session !== "active") return;
  session = "lost";
  pending = true;
}
export function retract() {
  if (session !== "lost" || canceled) return;
  canceled = true;
  pending = false;
}
export function dispatch() {
  if (session !== "lost") return;
  if (adopted) {
    session = "refused";
    return;
  }
  if (pending) notices++;
  header = true;
  pending = false;
  session = "renewed";
}
export function nextTurn() {
  if (session !== "renewed") return;
  if (pending) notices++;
  session = "continued";
}
export const noSilentReplacement = () =>
  (session !== "renewed" && session !== "continued") || (header && notices === 1);
export const preserveAdoption = () => !adopted || (notices === 0 && !header);
