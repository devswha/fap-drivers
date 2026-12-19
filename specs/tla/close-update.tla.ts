// One reconfigure, one rename, one close. Driver calls yield outside the
// record lease. The closer holds a separate guard through its final write.
let lifecycle = "open";
let update = "new";
let renamed = false;
let acknowledged = false;
let snapshot = "open";
let snapshotName = false;
let lease = "free";
let renameCommitted = false;

export function startUpdate() {
  if (lifecycle !== "open" || update !== "new") return;
  update = "inHook";
}
export function returnFromHook() {
  if (update !== "inHook" || lease !== "free") return;
  lease = "update";
  snapshot = lifecycle;
  snapshotName = renamed;
  update = "checked";
}
export function publishUpdate() {
  if (update !== "checked") return;
  lease = "free";
  if (snapshot !== "open") {
    update = "refused";
    return;
  }
  lifecycle = snapshot;
  renamed = snapshotName;
  update = "done";
}
export function rename() {
  if (lease !== "free" || lifecycle !== "open" || renameCommitted) return;
  renamed = true;
  renameCommitted = true;
}
export function beginClose() {
  if (lease !== "free" || lifecycle !== "open") return;
  lifecycle = "closing";
}
export function finishClose() {
  if (lifecycle !== "closing") return;
  lifecycle = "closed";
  acknowledged = true;
}
export const closedStaysClosed = () => !acknowledged || lifecycle === "closed";
export const renameSurvives = () => !renameCommitted || renamed;
