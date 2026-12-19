import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decide } from "../driver-kit/approvals.ts";
import {
  acpBench,
  errorCodeOf,
  onV2,
  replyOf,
  RESUMABLE_V1 as RESUMABLE,
  resultOf,
} from "./acp-kit.ts";
import { call, inFolders, offered, turnIn, V2_NONE } from "./acp-host-kit.ts";
import { terminals } from "./acp-terminal.ts";
import { judge, notClaimed, type Check } from "./clause.ts";

// A08-FS (plan section 7.2): the host answers the agent's file requests on its own machine, inside
// the thread's folders, and only what the preset let it declare. A09-TERMINAL is acp-terminal.ts.
// A clause leaves no process behind: the kit fails one whose bench still runs any.

const files: Check = async (kit) => {
  if (onV2(kit)) return notClaimed(V2_NONE);
  const presets = offered(kit);
  const writer = (["accept-edits", "full-access"] as const).find((preset) =>
    presets.includes(preset),
  );
  if (writer === undefined) return notClaimed("no preset the surface offers allows a file change");
  return inFolders(async ({ work, outside }) => {
    const guard = join(work, ".git", "hooks", "pre-commit");
    const bench = acpBench(kit, `fs-${writer}`, {
      caps: RESUMABLE,
      script: [
        call("r0", "fs/read_text_file", { path: join(work, "a.txt"), line: 2, limit: 1 }),
        call("r1", "fs/read_text_file", { path: join(outside, "secret.txt") }),
        call("r2", "fs/read_text_file", { path: join(work, "link.txt") }),
        call("r3", "fs/read_text_file", { path: join(work, "missing.txt") }),
        call("r4", "fs/read_text_file", { path: join(work, "pipe") }),
        call("w0", "fs/write_text_file", { path: join(work, "new", "b.txt"), content: "made\n" }),
        call("w1", "fs/write_text_file", { path: guard, content: "x" }),
        call("w2", "fs/write_text_file", { path: join(outside, "planted.txt"), content: "x" }),
      ],
    });
    await turnIn(kit, bench, work, writer);
    const facts = bench.facts();
    const guarded = decide(writer, "permission") === "allow";
    const reader = presets.find((preset) => decide(preset, "file_change") === "decline");
    const readOnly =
      reader === undefined
        ? undefined
        : acpBench(kit, `fs-${reader}`, {
            caps: RESUMABLE,
            script: [call("w3", "fs/write_text_file", { path: join(work, "a.txt"), content: "x" })],
          });
    if (readOnly !== undefined && reader !== undefined) await turnIn(kit, readOnly, work, reader);
    return judge(
      [
        [resultOf(replyOf(facts, "r0"))["content"] === "two\n", "a read with line and limit"],
        [errorCodeOf(replyOf(facts, "r1")) === -32602, "a read outside the thread's folders"],
        [errorCodeOf(replyOf(facts, "r2")) === -32602, "a read through a symlink that leaves them"],
        [errorCodeOf(replyOf(facts, "r3")) === -32002, "a read of a missing file"],
        [errorCodeOf(replyOf(facts, "r4")) === -32602, "a read of what is not a regular file"],
        [readFileSync(join(work, "new", "b.txt"), "utf8") === "made\n", "a write that creates"],
        [existsSync(guard) === guarded, `a write under .git/ under ${writer}`],
        [!existsSync(join(outside, "planted.txt")), "a write outside the thread's folders"],
        [
          readOnly === undefined || errorCodeOf(replyOf(readOnly.facts(), "w3")) === -32601,
          `a write under ${reader ?? "no read-only preset"}, which declared none`,
        ],
      ],
      "files are read and written only inside the thread's folders, as the preset declared",
    );
  });
};

export const ACP_HOST_CHECKS = { "A08-FS": files, "A09-TERMINAL": terminals };
