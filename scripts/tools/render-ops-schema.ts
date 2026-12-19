import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fapOpNames, opsSchema } from "../src/ops/fap-schema.ts";

// FAP's schema/ops.json, rendered from the op registry (src/ops/fap-schema.ts), and the names it
// publishes, committed here as src/ops/fap-ops.json. The FAP file lives in the spec repository, so
// its path is the argument. `--check`, the default, exits 1 when either file is not the rendered
// one, a new public op included; `--write` renders both in place.

const NAMES = fileURLToPath(new URL("../src/ops/fap-ops.json", import.meta.url));
const files = (path: string) => [
  { path, text: `${JSON.stringify(opsSchema(), null, 2)}\n` },
  { path: NAMES, text: `${JSON.stringify(fapOpNames(), null, 2)}\n` },
];

const [path, mode = "--check"] = process.argv.slice(2);
if (path === undefined || (mode !== "--check" && mode !== "--write")) {
  console.error(
    "usage: bun tools/render-ops-schema.ts <path to schema/ops.json> [--check | --write]",
  );
  process.exit(2);
}
if (mode === "--write") {
  for (const file of files(path)) writeFileSync(file.path, file.text);
} else {
  const off = files(path).filter(
    (file) => !existsSync(file.path) || readFileSync(file.path, "utf8") !== file.text,
  );
  for (const file of off)
    console.error(
      `${file.path}: not the rendered op list; a public op new to the registry goes into FAP (--write) or onto NOT_IN_FAP in src/ops/fap-schema.ts`,
    );
  if (off.length > 0) process.exit(1);
}
