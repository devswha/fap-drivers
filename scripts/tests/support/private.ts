// What committed wire may never hold: a person, a machine, a gateway, the folder a recording was
// made in, a key. fixtures.test.ts judges the recordings by it, event-samples.test.ts the samples.
export const PRIVATE = [
  /\/Users\//,
  /\/home\/(?!user\b)/,
  /\/var\/folders/,
  /var-folders/,
  /tmp\.[A-Za-z0-9]{8}/,
  /[\w.+-]+@(?!example\.com)[\w-]+\.(com|ai|dev|io)\b/,
  /mengmota|newyork|seoul/i,
  /\bsk-[A-Za-z0-9]{12,}/,
];
