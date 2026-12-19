// A reader can pause between scanning a slot and claiming it. Both a run
// claim and a steer promotion use the slot path captured by that scan.
let owner = "first";
let decision = "free";
let scanned = false;
let withdrawn = false;
let replaced = false;
let staleWrite = false;

export function scan() {
  if (owner === "first") scanned = true;
}
export function withdraw() {
  if (owner !== "first" || decision !== "free") return;
  decision = "cancel";
  withdrawn = true;
}
export function removePayload() {
  if (decision !== "cancel" || owner !== "first") return;
  owner = "absent";
  // The directory and decision outlive the payload.
}
export function replace() {
  if (owner !== "absent" || replaced) return;
  replaced = true;
  if (decision === "free") owner = "second";
}
export function takeSnapshot() {
  if (!scanned || owner === "absent" || decision !== "free") return;
  decision = "taken";
  staleWrite = owner === "second";
}
export const replacementIntact = () => !staleWrite;
export const withdrawalFinal = () => !withdrawn || decision !== "taken";
