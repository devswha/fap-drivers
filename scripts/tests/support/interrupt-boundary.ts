import { existsSync, writeFileSync } from "node:fs";
import { isRecord } from "../../src/core/disk/files.ts";

// Only the first process parks at the chosen frame. Its successor echoes the retry.
const [boundary, marker] = process.argv.slice(2);
if (!marker || !boundary) throw new Error("expected a frame type and a marker path");
const tell = (value: unknown): void => console.log(JSON.stringify(value));
for await (const line of console) {
  const frame: unknown = JSON.parse(line);
  if (!isRecord(frame)) throw new Error("expected a frame");
  const type = frame["type"];
  if (type === "prompt") tell({ type: "ack", id: frame["id"], status: "active" });
  if (type === boundary && !existsSync(marker)) {
    writeFileSync(marker, "");
    continue;
  }
  if (type === "hello") tell({ type: "ready", id: frame["id"] });
  if (type === "abort") tell({ type: "turn_ended", status: "interrupted" });
  if (type === "prompt")
    tell({ type: "turn_ended", status: "success", response: frame["message"] });
}
