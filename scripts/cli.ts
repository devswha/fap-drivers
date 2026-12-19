#!/usr/bin/env bun
import { main } from "./src/faces/cli/main.ts";

// Other machines and stored watch commands run this file by its path, so it stays here and hands
// its words to the command line face.
await main(process.argv.slice(2));
