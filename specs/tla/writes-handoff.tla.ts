// Symmetric live writers for one resource. The writes lease serializes create
// and handoff; both record leases protect the two saves from close.
let holders = 0;
let legacy = false;
let saving = false;
let success = false;
// A pre-existing three-holder set must shrink by close before a repair.
export function loadLegacy() {
  if (holders !== 0) return;
  holders = 3;
  legacy = true;
}
export function create() {
  if (saving || holders !== 0) return;
  holders = 1;
}
export function close() {
  if (saving || holders === 0) return;
  legacy = false;
  holders -= 1;
  success = false;
}
export function giveToNew() {
  if (saving || holders !== 1) return;
  holders += 1;
  saving = true;
  success = false;
}
export function retryToHolder() {
  if (saving || holders !== 2) return;
  saving = true;
}
export function secondSaveFails() {
  if (saving) saving = false;
}
export function secondSaveSucceeds() {
  if (!saving) return;
  holders -= 1;
  saving = false;
  success = true;
}
export const soleWriterOnSuccess = () => !success || holders === 1;
export const boundedPartial = () => holders <= 2 || (legacy && !saving && holders === 3);
export const noGap = () => !saving || holders >= 2;
