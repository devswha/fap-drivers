import { connect } from "../../sdk.ts";
import { release } from "./pause-gate.ts";

// One process of a cross-process create race, run as `create-at-go.ts <harness> <writes...>`: it
// connects and loads the harness registry (so the create after the start signal does no
// first-time loading), says `ready`, and waits for its first stdin line (the start signal). It then
// creates a thread with the given writes; the second stdin line, or the end of stdin, releases a
// create paused in its writes window (pause-gate.ts). The answer is printed as one JSON line.
const env = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);
const [harness = "echo", ...writes] = process.argv.slice(2);
const client = connect({ env, home: env["HOME"] ?? "" });
await client.harnesses();
await client.thread_list({ all_scope: true });
process.stdout.write("ready\n");

const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let text = "";
// Resolves once `count` lines have arrived, or at the end of stdin.
const lines = async (count: number): Promise<void> => {
  while (text.split("\n").length <= count) {
    const chunk = await reader.read();
    if (chunk.done) return;
    text += decoder.decode(chunk.value, { stream: true });
  }
};

await lines(1);
const created = client.thread_create({ harness, writes });
await lines(2);
release();
process.stdout.write(`${JSON.stringify(await created)}\n`);
