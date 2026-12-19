// Canonical SHA-256 digest of a pending request's display and execution fields (sisyphuslabs/omo-harness-skill#257, step 2).
// Both the runner raising the request and the client or face answering it derive this digest from
// the same nine fields so an approved decision cannot apply to a changed request.

const META = "_meta";

export type RequestDigestFields = {
  readonly request_kind: string;
  readonly approval_kind?: string;
  readonly title: string;
  readonly description?: string;
  readonly subject?: unknown;
  readonly options?: readonly unknown[];
  readonly schema?: unknown;
  readonly url?: string;
  readonly [META]?: unknown;
};

type Frame =
  | { readonly kind: "val"; readonly value: unknown }
  | { readonly kind: "lit"; readonly text: string };

// Iterative canonical JSON serializer (sorted object keys, undefined properties omitted) so deeply
// nested inputs never overflow the JS stack and non-JSON primitives (such as BigInt) return cleanly.
const canonicalJson = (root: unknown): string | undefined => {
  const stack: Frame[] = [{ kind: "val", value: root }];
  const out: string[] = [];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) continue;
    if (frame.kind === "lit") {
      out.push(frame.text);
      continue;
    }
    const { value } = frame;
    if (value === null || typeof value === "boolean" || typeof value === "string") {
      out.push(JSON.stringify(value));
      continue;
    }
    if (typeof value === "number") {
      out.push(Number.isFinite(value) ? JSON.stringify(value) : "null");
      continue;
    }
    if (typeof value !== "object") return undefined;
    if (Array.isArray(value)) {
      out.push("[");
      stack.push({ kind: "lit", text: "]" });
      for (let i = value.length - 1; i >= 0; i -= 1) {
        const item = value[i];
        stack.push(
          item === undefined ? { kind: "lit", text: "null" } : { kind: "val", value: item },
        );
        if (i > 0) stack.push({ kind: "lit", text: "," });
      }
      continue;
    }
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    out.push("{");
    stack.push({ kind: "lit", text: "}" });
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const pair = entries[i];
      if (pair === undefined) continue;
      stack.push({ kind: "val", value: pair[1] });
      stack.push({ kind: "lit", text: `${JSON.stringify(pair[0])}:` });
      if (i > 0) stack.push({ kind: "lit", text: "," });
    }
  }
  return out.join("");
};

const pickedFields = (request: RequestDigestFields): Readonly<Record<string, unknown>> => ({
  request_kind: request.request_kind,
  ...(request.approval_kind === undefined ? {} : { approval_kind: request.approval_kind }),
  title: request.title,
  ...(request.description === undefined ? {} : { description: request.description }),
  ...(request.subject === undefined ? {} : { subject: request.subject }),
  ...(request.options === undefined ? {} : { options: request.options }),
  ...(request.schema === undefined ? {} : { schema: request.schema }),
  ...(request.url === undefined ? {} : { url: request.url }),
  ...(request[META] === undefined ? {} : { [META]: request[META] }),
});

/** Canonical SHA-256 hex digest of `request`, or `undefined` if it holds a non-JSON value. */
export const tryRequestDigest = (request: RequestDigestFields): string | undefined => {
  const canonical = canonicalJson(pickedFields(request));
  if (canonical === undefined) return undefined;
  return new Bun.CryptoHasher("sha256").update(canonical).digest("hex");
};

/** Canonical SHA-256 hex digest of `request`; throws `TypeError` if unserializable. */
export const requestDigest = (request: RequestDigestFields): string => {
  const digest = tryRequestDigest(request);
  if (digest === undefined) throw new TypeError("Request contains a non-JSON value.");
  return digest;
};
