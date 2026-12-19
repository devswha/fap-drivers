import { execFileSync, execSync, fork, spawn, spawnSync } from "node:child_process";
import { closeSync, createWriteStream, openSync, writeFile } from "node:fs";
import { once } from "node:events";
import { mkdir, open, writeFile as write } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { asWriter } from "../../src/core/process/writers.ts";

const state = process.env["FAP_DRIVERS_STATE"];
if (!state) throw new Error("missing state");
const dir = join(state, "threads", "owned");
await mkdir(dir, { recursive: true });
const handle = await asWriter(dir, () => open(join(dir, "escaped-handle"), "w"));
try {
  await handle.writeFile("after release");
} finally {
  await handle.close();
}
await promisify(writeFile)(join(dir, "callback"), "no scope");
await asWriter(join(state, "threads", "other"), () =>
  write(join(dir, "wrong-thread"), "wrong scope"),
);
await mkdir(join(state, "idempotency"), { recursive: true });
await write(join(state, "idempotency", "key.json"), "no scope");
// Output files opened inside the scope and handed to a child after it ended.
const sinks = await asWriter(dir, async () =>
  Object.fromEntries(
    ["exec-sync", "spawn-sync", "spawn", "exec-file-sync", "fork", "bun-fd3"].map((name) => [
      name,
      openSync(join(dir, `cp-${name}`), "w"),
    ]),
  ),
);
const out = (name: string) => ["ignore", sinks[name] ?? "ignore", "ignore"] as const;
execSync("true", { stdio: [...out("exec-sync")] });
spawnSync("true", [], { stdio: [...out("spawn-sync")] });
execFileSync("true", [], { stdio: [...out("exec-file-sync")] });
await new Promise((done) => spawn("true", [], { stdio: [...out("spawn")] }).on("exit", done));
const forked = fork("noop", [], { execPath: "true", stdio: [...out("fork"), "ipc"] });
await new Promise((done) => forked.on("exit", done));
// A further Bun stdio slot: the child writes its fd 3, opened inside the scope.
Bun.spawnSync(["sh", "-c", "printf outside >&3"], {
  stdio: ["ignore", "ignore", "ignore", sinks["bun-fd3"] ?? "ignore"],
});
for (const fd of Object.values(sinks)) closeSync(fd);
// A write stream opened inside the scope and handed to a child that writes bytes after it ended.
const stream = await asWriter(dir, async () => {
  const opened = createWriteStream(join(dir, "cp-stream"));
  await once(opened, "open");
  return opened;
});
spawnSync("sh", ["-c", "printf outside"], { stdio: ["ignore", stream, "ignore"] });
await asWriter(dir, () => new Promise<void>((done) => stream.end(done)));
Bun.spawnSync(["true"], { stdout: Bun.file(join(dir, "bun-spawn-sync")) });
await asWriter(dir, async () => {
  const helper = Bun.spawn([
    process.execPath,
    "-e",
    'await Bun.write(process.argv[1],"not my token")',
    join(dir, "child-write"),
  ]);
  if ((await helper.exited) !== 0) throw new Error("child control failed");
});
