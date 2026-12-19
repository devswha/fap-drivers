import { mock } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitForFile } from "../../src/core/disk/files.ts";

// Preloaded into one writer process: `PAUSE_AT=<file under src/core>:<export>` holds the first
// call of that export until `PAUSE_GATE` exists, after creating `<gate>.reached`. With
// `PAUSE_INSIDE=1` it holds inside the call instead, where its last argument (a callback) starts:
// after `asWriter` registered its marker. The product code is the same; only this process's
// binding of that export waits once.

const [file, name] = (process.env["PAUSE_AT"] ?? "").split(":");
const gate = process.env["PAUSE_GATE"];
if (file === undefined || name === undefined || gate === undefined) {
  throw new TypeError("PAUSE_AT=<file>:<export> and PAUSE_GATE=<path> are required");
}
const path =
  file === "fsp" ? "node:fs/promises" : join(import.meta.dir, "..", "..", "src", "core", file);
const real: Record<string, unknown> = { ...(await import(path)) };
const original = real[name === "destination" ? "rename" : name];
if (typeof original !== "function") throw new TypeError(`${file} exports no function ${name}`);
const hold = async (): Promise<void> => {
  if (existsSync(`${gate}.reached`)) return;
  writeFileSync(`${gate}.reached`, String(process.pid));
  if (!(await waitForFile(gate, 30_000))) throw new Error("pause timed out");
};
const inside = process.env["PAUSE_INSIDE"] === "1";
void mock.module(path, () => ({
  ...real,
  [name]: async (...args: unknown[]): Promise<unknown> => {
    const match = process.env["PAUSE_MATCH"];
    if (process.env["PAUSE_ROOT_REMOVE"] && !/\/threads\/[^/]+$/.test(String(args[0])))
      return Reflect.apply(original, undefined, args);
    if (match !== undefined && !String(args[0]).includes(match))
      return Reflect.apply(original, undefined, args);
    if (process.env["PAUSE_AFTER"] === "1") {
      const answer: unknown = await Reflect.apply(original, undefined, args);
      await hold();
      return answer;
    }
    const callback = args.findIndex((arg) => typeof arg === "function");
    const last = args[callback];
    if (!inside || typeof last !== "function") {
      await hold();
      return Reflect.apply(original, undefined, args);
    }
    const held = async (...inner: unknown[]): Promise<unknown> => {
      await hold();
      return Reflect.apply(last, undefined, inner);
    };
    args[callback] = held;
    return Reflect.apply(original, undefined, args);
  },
}));

if (file === "fsp" && name === "destination") {
  const wrappers = Object.fromEntries(
    ["open", "rename", "appendFile", "writeFile"].map((op) => {
      const method = real[op];
      if (typeof method !== "function") throw new Error(op);
      return [
        op,
        async (...args: unknown[]) => {
          const destination = args[op === "rename" ? 1 : 0];
          if (destination === process.env["PAUSE_MATCH"] && args[1] !== "r") await hold();
          return Reflect.apply(method, undefined, args);
        },
      ];
    }),
  );
  void mock.module(path, () => ({ ...real, ...wrappers }));
}
