// One queued slot, with the same cancellation claim across close, runner and retract.
let owner = "none";
let stored = false;
let events = 0;
let archived = false;
export function retract() {
  if (owner === "none") owner = "retract";
}
export function close() {
  if (owner === "none") owner = "closer";
}
export function runner() {
  if (owner === "none") owner = "runner";
}
export function persist() {
  if (owner !== "none" && owner !== "cut") stored = true;
}
export function crash() {
  if (!archived && owner !== "none") owner = "cut";
}
export function recover() {
  if (owner === "cut") owner = "closer";
}
export function announce() {
  if (owner !== "cut" && stored && events === 0) events++;
}
export function archive() {
  if (!stored || owner === "cut") return;
  // Closing also repairs a result-only cancellation before returning.
  if (events === 0) events++;
  archived = true;
}
export const resultBeforeEvent = () => events === 0 || stored;
export const terminalOnce = () => events <= 1;
export const archiveComplete = () => !archived || (stored && events === 1);
