// The live proof of plan section 7.4 for one ACP agent: one run per agent per milestone (D9).
// Usage: bun dev/live-acp-proof.ts <harness id> [--image <png>]. Run on a Linux build box, never on
// a person's machine. A key, where the agent needs one, is handed through connect({ env }) by the
// caller, read from the vault at run time; this script never reads, prints or argv-passes one.
//
// DRAFT for P8: it uses request events (P3), content blocks (P4) and the ACP wire (P5, P6), so it
// runs once those are merged. Each step prints one line; the script exits 1 at the first miss.
import { mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "../sdk.ts";

const [harnessId, ...rest] = process.argv.slice(2);
if (harnessId === undefined)
  throw new Error("usage: live-acp-proof.ts <harness id> [--image <png>]");
const imageAt = rest.indexOf("--image");
const image = imageAt < 0 ? undefined : rest[imageAt + 1];

const client = connect();
const work = mkdtempSync(join(tmpdir(), "acp-live-"));
const target = join(work, "note.txt");
writeFileSync(target, "alpha\n");
const step = (name: string, holds: boolean, detail: string): void => {
  console.log(`${holds ? "PASS" : "FAIL"} ${name}: ${detail}`);
  if (!holds) process.exit(1);
};
const ok = <T>(result: { kind: string } & T): T => {
  if (result.kind !== "ok") throw new Error(JSON.stringify(result));
  return result;
};

// 1. harnesses() shows the agent with what the probe read from its initialize answer.
const rows = ok(await client.harnesses({ refresh: true }));
const row = rows.harnesses.find((h) => h.id === harnessId);
step("probe", row !== undefined, JSON.stringify(row?.surfaces?.map((s) => [s.id, s.capabilities])));

// 2. Under accept-edits the agent reads and edits a file; the request pair appears, the edit lands.
const created = ok(
  await client.thread_create({
    harness: harnessId,
    cwd: work,
    permission_preset: "accept-edits",
    prompt: `Read ${target}, then replace its one line with "beta". Reply DONE.`,
  }),
);
const thread = created.thread.thread;
const events: { type: string }[] = [];
for await (const event of client.events({ thread, until_idle: true, vocabulary: 2 }))
  events.push(event);
const kinds = new Set(events.map((e) => e.type));
step("request pair", kinds.has("request") && kinds.has("request_resolved"), [...kinds].join(","));
step(
  "edit on disk",
  readFileSync(target, "utf8").trim() === "beta",
  readFileSync(target, "utf8").trim(),
);

// 3. A second turn in the same thread runs a shell command (resumed session).
ok(
  await client.thread_send({
    thread,
    message: "Run `uname -s` in a shell and reply with its output.",
  }),
);
const second = ok(await client.thread_read({ thread, wait_ms: 600_000 }));
step("second turn", second.turns.at(-1)?.status === "success", second.turns.at(-1)?.response ?? "");

// 4. An image, where the agent takes images (content.image).
if (image !== undefined) {
  const data = readFileSync(image).toString("base64");
  ok(
    await client.thread_send({
      thread,
      content: [
        { type: "text", text: "What color is this image? One word." },
        { type: "image", data, mime_type: "image/png" },
      ],
    }),
  );
  const third = ok(await client.thread_read({ thread, wait_ms: 600_000 }));
  step("image", third.turns.at(-1)?.status === "success", third.turns.at(-1)?.response ?? "");
}

// 5. A turn is interrupted.
ok(
  await client.thread_send({ thread, message: "Count slowly from 1 to 500, one number per line." }),
);
ok(await client.thread_interrupt({ thread }));
const stopped = ok(await client.thread_read({ thread, wait_ms: 120_000 }));
step(
  "interrupt",
  stopped.turns.at(-1)?.status === "interrupted",
  stopped.turns.at(-1)?.status ?? "",
);

// 6. The thread is closed and nothing of it is left running.
ok(await client.thread_close({ thread, graceful: false }));
// The agent and every terminal it started run in the thread's folder: none may be left there.
const left = (
  await Array.fromAsync(new Bun.Glob("[0-9]*").scan({ cwd: "/proc", onlyFiles: false }))
).filter((pid) => {
  try {
    return readlinkSync(`/proc/${pid}/cwd`).startsWith(work);
  } catch {
    return false;
  }
});
step("closed", left.length === 0, left.length === 0 ? "no process" : `pids ${left.join(" ")}`);
