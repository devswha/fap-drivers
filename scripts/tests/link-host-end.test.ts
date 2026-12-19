import { expect, test } from "bun:test";
import { encode, LINK_VERSIONS } from "../src/link/frames.ts";
import { type Pipe } from "../src/link/pipe.ts";
import { serveLink } from "../src/link/serve.ts";
import { pipePair } from "./support/fault-pipe.ts";
import { virtualClock } from "./support/virtual-clock.ts";

for (const path of ["invalid", "close", "cleanup error"]) {
  test(`host releases an EOF-dependent reader on ${path}`, async () => {
    const pair = pipePair();
    const returning = Promise.withResolvers<boolean>();
    const failure = new Error("reader cleanup failed");
    const replies: string[] = [];
    let closed = false;
    const releaseReader = async () => {
      returning.resolve(closed);
      await pair.far.ended;
      if (path === "cleanup error") throw failure;
    };
    const pipe: Pipe = {
      ...pair.far,
      async write(line) {
        await pair.far.write(line);
        replies.push(line);
      },
      async close() {
        closed = true;
        await pair.far.close();
      },
      lines: {
        async *[Symbol.asyncIterator]() {
          try {
            if (path === "close") {
              yield encode({ id: 1, method: "hello", params: { versions: LINK_VERSIONS } });
              yield encode({ id: 2, method: "close", params: {} });
            } else yield "not a frame";
          } finally {
            await releaseReader();
          }
        },
      },
    };
    const served = serveLink(pipe, virtualClock().clock, () =>
      Promise.resolve({ kind: "ok" }),
    ).catch((error: unknown) => error);
    const released = await returning.promise;
    if (!released) pair.cut(); // Release the broken implementation without advancing idle time.
    expect(await served).toBe(path === "cleanup error" ? failure : undefined);
    expect(released).toBe(true);
    if (path === "close") expect(replies).toContain(encode({ id: 2, result: {} }));
  });
}
