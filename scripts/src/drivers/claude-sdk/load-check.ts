import { importSdk } from "./load.ts";

// Run in a fresh process by the surface's usability check: it loads the package the way a runner
// does, so a module the entry imports that has gone missing is found before a thread picks sdk.
const dir = process.argv[2];
if (dir === undefined) throw new Error("usage: bun load-check.ts <package folder>");
await importSdk(dir);
