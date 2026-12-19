import { mock } from "bun:test";
import * as fs from "node:fs";
import * as promises from "node:fs/promises";

export type Audit = (op: string, path: unknown) => void;
const mutators = [
  "appendFile",
  "chmod",
  "chown",
  "copyFile",
  "cp",
  "fchmod",
  "fchown",
  "fdatasync",
  "fsync",
  "ftruncate",
  "futimes",
  "lchmod",
  "lchown",
  "link",
  "lutimes",
  "mkdir",
  "mkdtemp",
  "mkdtempDisposable",
  "open",
  "rename",
  "rm",
  "rmdir",
  "symlink",
  "truncate",
  "unlink",
  "utimes",
  "write",
  "writeFile",
  "writev",
];
const modifying = (flags: unknown) =>
  typeof flags === "number"
    ? !!(
        flags &
        (fs.constants.O_WRONLY |
          fs.constants.O_RDWR |
          fs.constants.O_CREAT |
          fs.constants.O_TRUNC |
          fs.constants.O_APPEND)
      )
    : typeof flags === "string" && /[wa+]/.test(flags);
const object = (value: unknown): value is object => typeof value === "object" && value !== null;
// Handles and streams can outlive the call that opened them. Bind their path, not
// their opening scope: authorization must still be live when each method is used.
export const watchMethods = (
  target: object,
  names: readonly string[],
  invoke: (name: string, args: unknown[], proceed: () => unknown) => unknown,
) => {
  for (const name of names) {
    const real: unknown = Reflect.get(target, name);
    if (typeof real !== "function") continue;
    Object.defineProperty(target, name, {
      configurable: true,
      writable: true,
      value: (...args: unknown[]) => invoke(name, args, () => Reflect.apply(real, target, args)),
    });
  }
};
export const wrapFs = (audit: Audit) => {
  const fds = new Map<number, unknown>();
  // A write stream opens its file itself, past these wrappers: it is known by the stream object,
  // so handing the stream to a child names the file it writes.
  const streams = new WeakMap<object, unknown>();
  const pathOf = (value: unknown): unknown =>
    typeof value === "number"
      ? fds.get(value)
      : object(value) && streams.has(value)
        ? streams.get(value)
        : object(value) && "fd" in value && typeof value.fd === "number"
          ? fds.get(value.fd)
          : value;
  const stream = (value: unknown, path: unknown) => {
    if (object(value)) streams.set(value, path);
    if (object(value))
      watchMethods(value, ["write", "end"], (name, _args, go) => {
        audit(`stream.${name}`, path);
        return go();
      });
    return value;
  };
  const handle = (value: unknown, path: unknown) => {
    if (object(value) && "fd" in value && typeof value.fd === "number") {
      const fd = value.fd;
      fds.set(fd, path);
      watchMethods(
        value,
        [
          "appendFile",
          "chmod",
          "chown",
          "datasync",
          "sync",
          "truncate",
          "utimes",
          "write",
          "writeFile",
          "writev",
          "createWriteStream",
          "close",
        ],
        (name, _args, go) => {
          if (name === "close") {
            fds.delete(fd);
            return go();
          }
          audit(`FileHandle.${name}`, path);
          return name === "createWriteStream" ? stream(go(), path) : go();
        },
      );
    }
    return value;
  };
  const wrap = (api: object, mode: "sync" | "promise" | "callback") => {
    const wrapped: Record<string, unknown> = {};
    for (const name of [...mutators, "close", "createWriteStream"]) {
      const key = mode === "sync" ? `${name}Sync` : name;
      const real: unknown = Reflect.get(api, key);
      if (typeof real !== "function") continue;
      wrapped[key] = (...args: unknown[]) => {
        const path = pathOf(args[0]);
        const go = (): unknown => Reflect.apply(real, api, args);
        if (name === "close") {
          if (typeof args[0] === "number") fds.delete(args[0]);
          return go();
        }
        if (name === "open") {
          if (modifying(args[1])) audit(key, path);
          if (mode === "promise") return Promise.resolve(go()).then((v) => handle(v, path));
          if (mode === "sync") {
            const fd = go();
            if (typeof fd === "number") fds.set(fd, path);
            return fd;
          }
          const cb = args.at(-1);
          if (typeof cb === "function")
            args[args.length - 1] = (err: unknown, fd: unknown) => {
              if (!err && typeof fd === "number") fds.set(fd, path);
              return Reflect.apply(cb, undefined, [err, fd]);
            };
          return go();
        }
        if (name === "createWriteStream") {
          const opts = args[1];
          const dest = object(opts) && "fd" in opts ? pathOf(opts.fd) : path;
          audit(key, dest);
          return stream(go(), dest);
        }
        // Rename mutates both entries. Copy, link and symlink publish at the destination.
        if (!["copyFile", "cp", "symlink", "link"].includes(name)) audit(key, path);
        if (["rename", "copyFile", "cp", "symlink", "link"].includes(name)) audit(key, args[1]);
        return go();
      };
    }
    return wrapped;
  };
  const p = { ...promises, ...wrap(promises, "promise") };
  const f = { ...fs, ...wrap(fs, "callback"), ...wrap(fs, "sync"), promises: p };
  void mock.module("node:fs/promises", () => ({ ...p, default: p }));
  void mock.module("node:fs", () => ({ ...f, default: f }));
  return pathOf;
};
