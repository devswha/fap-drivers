// A host emits the end of an earlier turn after the cursor. A redial asks
// for a sequence suffix; the original turn constraint belongs to the caller.
let phase = "start";
let explicitSeq = false;
let earlierSeen = false;
let wantedSeen = false;
let cursorCount = 0;

export function chooseSequence() {
  if (phase === "start") explicitSeq = true;
}
export function cursor() {
  if (phase !== "start") return;
  cursorCount++;
  phase = "connected";
}
export function lose() {
  if (phase === "connected") phase = "lost";
}
// A failed poll setup is retried from the same cursor, without delivery.
export function armFailed() {
  if (phase === "resumed") phase = "lost";
}
export function redial() {
  if (phase === "lost") phase = "resumed";
}
export function earlier() {
  if (phase !== "connected" && phase !== "resumed") return;
  const hostSent = explicitSeq || phase === "resumed";
  earlierSeen = hostSent && explicitSeq;
  phase = "advanced";
}
export function wanted() {
  if (phase !== "advanced") return;
  wantedSeen = true;
  phase = "ended";
}
export const turnFloor = () => explicitSeq || !earlierSeen;
export const complete = () => phase !== "ended" || (wantedSeen && earlierSeen === explicitSeq);
export const oneStart = () => phase === "start" || cursorCount === 1;
export const noEarlyDelivery = () => phase !== "lost" || (!earlierSeen && !wantedSeen);
