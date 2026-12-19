import { expect, test } from "bun:test";
import { http, HttpUnreachable } from "../src/core/primitives/http.ts";

test("a request past its deadline is a timeout that keeps the query and headers out", async () => {
  using server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  const failed = await http(`http://127.0.0.1:${server.port}/trpc/x?input=secret-input`, {
    headers: { Authorization: "Token secret-token" },
    timeout_ms: 50,
  }).catch((error: unknown) => error);

  expect(failed).toBeInstanceOf(HttpUnreachable);
  expect(failed).toMatchObject({
    code: "timeout",
    message: expect.stringContaining(`GET http://127.0.0.1:${server.port}/trpc/x`),
  });
  expect(String(failed)).not.toContain("secret");
});

test("a refused connection is unreachable, not a bare TypeError", async () => {
  const port = (() => {
    using probe = Bun.serve({ port: 0, fetch: () => new Response() });
    return probe.port;
  })();
  const failed = await http(`http://127.0.0.1:${port}/`, { timeout_ms: 5_000 }).catch(
    (error: unknown) => error,
  );

  expect(failed).toMatchObject({ name: "HttpUnreachable", code: "unreachable" });
});

test("the caller's signal is the deadline when it brings one", async () => {
  using server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  const stop = new AbortController();
  const pending = http(`http://127.0.0.1:${server.port}/`, { signal: stop.signal });
  stop.abort();

  expect(await pending.catch((error: unknown) => error)).toMatchObject({ name: "AbortError" });
});
