// Up to three rows. Digits 1 and 2 represent known zero and unknown counts.
// Keep a separate projection of the wire order before validating each row.
let received = 0;
let expected = 0;
let invalid = 0;
let pending = 0;
let decoded = 0;
let dropped = 0;
export function zero() {
  if (received === 3 || pending !== 0) return;
  received += 1;
  expected = expected * 10 + 1;
  pending = 1;
}
export function unknownCount() {
  if (received === 3 || pending !== 0) return;
  received += 1;
  expected = expected * 10 + 2;
  pending = 2;
}
export function malformed() {
  if (received === 3 || pending !== 0) return;
  received += 1;
  invalid += 1;
  pending = 3;
}
export function validate() {
  if (pending === 0) return;
  if (pending === 3) dropped += 1;
  else decoded = decoded * 10 + pending;
  pending = 0;
}
export const siblings = () => pending !== 0 || decoded === expected;
export const diagnostics = () => pending !== 0 || dropped === invalid;
