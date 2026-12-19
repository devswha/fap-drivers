import { readFileSync, writeFileSync } from "node:fs";
import { streamSchema } from "../src/core/events/stream-schema.ts";

// FAP's schema/events.json, rendered from the host's event schemas (src/core/events/stream-schema.ts).
// The file lives in the FAP spec repository, so its path is the argument. `--check`, the default,
// exits 1 when the file is not the rendered schema; `--write` renders it in place.

const rendered = (): string => `${JSON.stringify(streamSchema(), null, 2)}\n`;

const [path, mode = "--check"] = process.argv.slice(2);
if (path === undefined || (mode !== "--check" && mode !== "--write")) {
  console.error(
    "usage: bun tools/render-events-schema.ts <path to schema/events.json> [--check | --write]",
  );
  process.exit(2);
}
if (mode === "--write") {
  writeFileSync(path, rendered());
} else if (readFileSync(path, "utf8") !== rendered()) {
  console.error(
    `${path}: not the rendered event schema; run bun tools/render-events-schema.ts ${path} --write`,
  );
  process.exit(1);
}
