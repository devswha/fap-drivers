// Every HTTP request this codebase makes leaves through `http` (lint rule one-http-client). It owns
// three things a bare fetch leaves to each caller:
// - a deadline: a request has either `timeout_ms` or a caller's signal (a test's virtual clock),
//   so no client runs on fetch's default of waiting forever;
// - one error shape: no answer at all is an HttpUnreachable with a code, never a bare TypeError
//   or DOMException; an answer of any status is the caller's to read;
// - redaction: what it says about a request names the method, origin and path only, never the
//   query, headers or body, which carry tokens and inputs.

export type HttpInit = RequestInit &
  ({ readonly timeout_ms: number } | { readonly signal: AbortSignal });

/** No answer: the deadline passed (`timeout`), or the connection was refused or reset. */
export class HttpUnreachable extends Error {
  readonly code: "timeout" | "unreachable";
  constructor(code: "timeout" | "unreachable", message: string) {
    super(message);
    this.name = "HttpUnreachable";
    this.code = code;
  }
}

export const http = async (url: string | URL, init: HttpInit): Promise<Response> => {
  const { timeout_ms, signal, ...rest } = { timeout_ms: undefined, ...init };
  const deadline = timeout_ms === undefined ? undefined : AbortSignal.timeout(timeout_ms);
  const signals = [signal, deadline].filter((each) => each instanceof AbortSignal);
  const { origin, pathname } = new URL(url);
  const where = `${rest.method ?? "GET"} ${origin}${pathname}`;
  try {
    return await fetch(url, { ...rest, signal: AbortSignal.any(signals) });
  } catch (error) {
    if (deadline?.aborted === true)
      throw new HttpUnreachable("timeout", `${where}: no answer within ${timeout_ms} ms`);
    if (error instanceof TypeError)
      throw new HttpUnreachable("unreachable", `${where}: ${error.message}`);
    throw error;
  }
};
