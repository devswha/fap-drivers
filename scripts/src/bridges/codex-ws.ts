#!/usr/bin/env bun
// The runner's child for a codex app server that is already running. The server's control
// socket speaks one JSON-RPC message per WebSocket text frame after an HTTP upgrade; the runner
// speaks newline-delimited JSON on stdio. This bridge holds the one WebSocket and copies messages
// both ways. It sends nothing but those messages: never its own environment.
//
//   bun codex-ws.ts <socket>

const [socket] = Bun.argv.slice(2);
if (socket === undefined) {
  process.stderr.write("usage: codex-ws.ts <socket>\n");
  process.exit(2);
}

const ws = new WebSocket(`ws+unix://${socket}`);
const opened = Promise.withResolvers<void>();
let open = false;

ws.onopen = () => {
  open = true;
  opened.resolve();
};
ws.onmessage = (event) => {
  const text = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data);
  process.stdout.write(`${text.replaceAll("\n", " ")}\n`);
};
ws.onerror = () => {
  if (!open) process.stderr.write(`cannot open a WebSocket on ${socket}\n`);
};
ws.onclose = (event) => {
  const why = event.reason === "" ? "" : `: ${event.reason}`;
  process.stderr.write(`the codex app server closed the connection (${event.code}${why})\n`);
  process.exit(open && event.code === 1000 ? 0 : 1);
};

await opened.promise;
for await (const line of console) {
  if (line.trim() !== "") ws.send(line);
}
ws.close(1000);
