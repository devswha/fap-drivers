import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { hangBell } from "../../src/core/thread-store/inbox-bell.ts";

// Hangs one inbox bell on the thread folder named by its argument, as a runner's inbox does.
const thread = process.argv[2];
if (thread === undefined) throw new TypeError("usage: bell-holder.ts <thread dir>");
mkdirSync(join(thread, "turns"), { recursive: true });
hangBell(thread, () => undefined);
