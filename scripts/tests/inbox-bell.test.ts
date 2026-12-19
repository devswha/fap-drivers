import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForFile } from "../src/core/disk/files.ts";
import { hangBell, ringBell } from "../src/core/thread-store/inbox-bell.ts";
import { makeRig } from "./support/rig.ts";

// Every inbox hangs a bell for as long as it is open and takes it down when it closes. A hung bell
// may hold nothing the rest of the process needs: no worker thread waiting on it, and once it is
// taken down, no descriptor and nothing left in turns/.

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-bell-"));
  mkdirSync(join(dir, "turns"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const openDescriptors = (): number =>
  readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length;

const cycle = async (thread: string): Promise<void> => {
  const rung = Promise.withResolvers<void>();
  const takeDown = hangBell(thread, () => rung.resolve());
  await ringBell(thread);
  await rung.promise;
  await takeDown();
};

test("fifty inboxes that hear a ring and close leave no descriptor and no bell behind", async () => {
  // The first cycle may open what the runtime keeps for itself (its event poll); the rest open none.
  // The count is the whole process's, which an earlier file's late cleanup can still lower while
  // this runs, so a leak shows as growth, never as a smaller count.
  await cycle(dir);
  const before = openDescriptors();
  for (let round = 0; round < 50; round += 1) await cycle(dir);

  expect(openDescriptors()).toBeLessThanOrEqual(before);
  expect(readdirSync(join(dir, "turns"))).toEqual([]);
}, 20_000);

const streamed = (file: string): Promise<string> =>
  new Promise((resolve, reject) => {
    let text = "";
    const stream = createReadStream(file, "utf8");
    stream.on("data", (chunk) => {
      text += String(chunk);
    });
    stream.on("end", () => resolve(text));
    stream.on("error", reject);
  });

// The runtime reads files (Bun.file, read streams) on a few worker threads, two on a two-CPU
// runner: a bell that kept one waiting would leave a held turn's output unread.
test("while many bells are hung, the process's own file reads still complete", async () => {
  const threads = Array.from({ length: 64 }, (_, at) => {
    const thread = join(dir, `thread-${at}`);
    mkdirSync(join(thread, "turns"), { recursive: true });
    return thread;
  });
  const file = join(dir, "note.txt");
  writeFileSync(file, "still answered");
  const takeDowns = threads.map((thread) => hangBell(thread, () => undefined));
  try {
    expect(await Bun.file(file).text()).toBe("still answered");
    expect(await streamed(file)).toBe("still answered");
  } finally {
    await Promise.all(takeDowns.map((takeDown) => takeDown()));
  }
}, 5_000);

const HOLD = join(import.meta.dir, "support", "bell-bound-hold.ts");
const HOLDER = join(import.meta.dir, "support", "bell-holder.ts");

// A runner killed the moment its bell's socket is bound: answers that socket's path.
const killedJustBound = async (thread: string): Promise<string> => {
  const mark = join(dir, `bound-${crypto.randomUUID()}`);
  const holder = Bun.spawn([process.execPath, "--preload", HOLD, HOLDER, thread], {
    env: { ...process.env, HOLD_MARK: mark },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    expect(await waitForFile(mark, 10_000)).toBe(true);
    const socket = readFileSync(mark, "utf8");
    expect(existsSync(socket)).toBe(true);
    return socket;
  } finally {
    holder.kill("SIGKILL");
    await holder.exited;
  }
};

test("a bell whose runner was killed right after binding its socket is reclaimed by the next inbox", async () => {
  const socket = await killedJustBound(dir);

  const takeDown = hangBell(dir, () => undefined);
  await takeDown();

  expect(existsSync(socket)).toBe(false);
}, 20_000);

test("a bell whose runner was killed right after binding its socket is reclaimed by the rig", async () => {
  const rig = makeRig();
  const socket = await killedJustBound(join(rig.base, "state", "threads", "bound"));

  rig.dispose();

  expect(existsSync(socket)).toBe(false);
}, 20_000);
