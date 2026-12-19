import { basename } from "node:path";
import { watchMethods, type Audit } from "./audit-fs.ts";

export const wrapBun = (audit: Audit, preload: string) => {
  const paths = new WeakMap<object, unknown>();
  const pathOf = (value: unknown) =>
    value !== null && typeof value === "object" ? paths.get(value) : value;
  Bun.file = new Proxy(Bun.file, {
    apply(fn, self, args) {
      const file: Bun.BunFile = Reflect.apply(fn, self, args);
      const path = args[0];
      paths.set(file, path);
      watchMethods(file, ["write", "delete", "unlink", "writer"], (name, _args, go) => {
        audit(`Bun.file.${name}`, path);
        const result = go();
        if (name === "writer" && result !== null && typeof result === "object")
          watchMethods(result, ["write", "flush", "end"], (op, _sinkArgs, proceed) => {
            audit(`FileSink.${op}`, path);
            return proceed();
          });
        return result;
      });
      return file;
    },
  });
  Bun.write = new Proxy(Bun.write, {
    apply(fn, self, args) {
      audit("Bun.write", pathOf(args[0]));
      return Reflect.apply(fn, self, args);
    },
  });
  // A Bun helper gets its own audit and its own empty scope stack. This includes
  // the actual detached runner; no caller's token is inherited across a spawn. Only an
  // auditing process (WRITE_AUDIT set) hands the preload on; any other spawn is untouched.
  const launch = <T extends (...args: never[]) => unknown>(name: string, target: T): T =>
    new Proxy(target, {
      apply(fn, self, args) {
        const [command, options] = args;
        const opts = Array.isArray(command) ? options : command;
        if (opts) {
          audit(`${name}.stdout`, pathOf(opts.stdout ?? opts.stdio?.[1]));
          audit(`${name}.stderr`, pathOf(opts.stderr ?? opts.stdio?.[2]));
          const further: unknown[] = Array.isArray(opts.stdio) ? opts.stdio.slice(3) : [];
          further.forEach((slot, index) => audit(`${name}.stdio[${index + 3}]`, pathOf(slot)));
        }
        const argv: unknown = Array.isArray(command) ? command : opts?.cmd;
        if (
          process.env["WRITE_AUDIT"] &&
          Array.isArray(argv) &&
          typeof argv[0] === "string" &&
          (argv[0] === process.execPath || basename(argv[0]) === "bun") &&
          !argv.includes(preload)
        ) {
          const traced = [argv[0], "--preload", preload, ...argv.slice(1)];
          const env = {
            ...(opts?.env ?? process.env),
            WRITE_AUDIT: process.env["WRITE_AUDIT"],
            AUDIT_CHILD: "1",
            FAP_DRIVERS_STATE: opts?.env?.FAP_DRIVERS_STATE ?? process.env["FAP_DRIVERS_STATE"],
          };
          if (Array.isArray(command)) {
            args[0] = traced;
            args[1] = { ...opts, env };
          } else args[0] = { ...opts, env, cmd: traced };
        }
        return Reflect.apply(fn, self, args);
      },
    });
  Bun.spawn = launch("spawn", Bun.spawn);
  Bun.spawnSync = launch("Bun.spawnSync", Bun.spawnSync);
};
