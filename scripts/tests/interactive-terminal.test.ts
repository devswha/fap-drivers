import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeRig } from "./support/rig.ts";

// A stand-in hc. Only the test, acting as the person in the terminal, can dismiss a dialog.
// The bridge runs in a fresh home without access to a real agent or hc socket.
const program = `#!/bin/sh
set -eu
cd "$HOME"
case "$1" in
  run)
    for arg in "$@"; do
      case "$arg" in
        fap.instance=*) echo "\${arg#*=}" > instance ;;
      esac
    done
    echo blocked > state
    echo '{"address":"t1","state":"live"}'
    ;;
  get)
    [ -f state ] || exit 1
    instance=""
    if [ -f instance ]; then read -r instance < instance; fi
    read -r state < state
    printf '{"state":"live","address":"t1","labels":{"fap.thread":"demo","fap.instance":"%s"},"status":{"state":"%s"}}\\n' "$instance" "$state"
    ;;
  wait)
    echo '{"ended":true,"status":"blocked"}'
    ;;
  read)
    if [ -f sent ]; then printf 'review\\nanswer\\n'; fi
    ;;
  send)
    read -r state < state
    [ "$state" = idle ] || exit 1
    for arg in "$@"; do last="$arg"; done
    echo "$last" >> sent
    echo blocked > state
    echo '{"wait":{"ended":true,"status":"blocked"}}'
    ;;
  *) echo "$1" >> unexpected; exit 1 ;;
esac
`;

for (const interrupt of [false, true]) {
  test(
    interrupt
      ? "an interrupt during trust sends no prompt or key and retains first dispatch"
      : "the interactive bridge emits a notice for trust and approval, sends only the prompt and never resends it",
    async () => {
      const rig = makeRig();
      const command = join(rig.base, "hc");
      const state = join(rig.base, "state");
      const sent = join(rig.base, "sent");
      writeFileSync(command, program);
      chmodSync(command, 0o755);
      const bridge = join(import.meta.dir, "../src/bridges/hc-terminal.ts");
      const child = Bun.spawn([process.execPath, bridge, "--interactive", "--", "agy"], {
        env: {
          HOME: rig.base,
          PATH: rig.base,
          HC_SOCKET: join(rig.base, "absent.sock"),
          FAP_THREAD: "demo",
          FAP_TERMINAL_DIR: rig.base,
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
      try {
        const write = async (frame: object) => {
          await child.stdin.write(JSON.stringify(frame) + "\n");
          await child.stdin.flush();
        };
        await write({ type: "hello", id: "1", fap: 1 });
        const events: string[] = [];
        let notices = 0;
        let text = "";
        const decoder = new TextDecoder();
        for await (const chunk of child.stdout) {
          text += decoder.decode(chunk, { stream: true });
          const lines = text.split("\n");
          text = lines.pop() ?? "";
          for (const line of lines) {
            const event: { type: string; status?: string; undispatched?: boolean } =
              JSON.parse(line);
            events.push(event.type);
            if (event.type === "ready") {
              await write({ type: "prompt", id: "2", message: "review" });
              if (!interrupt) await child.stdin.end();
            }
            if (event.type === "notice") {
              notices += 1;
              if (notices === 1) {
                expect(existsSync(sent)).toBe(false);
                if (interrupt) {
                  await write({ type: "abort" });
                  await child.stdin.end();
                } else writeFileSync(state, "idle\n");
              } else {
                expect(readFileSync(sent, "utf8")).toBe("review\n");
                writeFileSync(state, "done\n");
              }
            }
            if (event.type === "turn_ended") {
              expect(event.status).toBe(interrupt ? "interrupted" : "success");
              expect(event.undispatched).toBe(interrupt ? true : undefined);
            }
          }
        }
        const stderr = await new Response(child.stderr).text();
        expect(await child.exited, stderr).toBe(0);
        expect(existsSync(join(rig.base, "unexpected"))).toBe(false);
        if (interrupt) {
          expect(existsSync(sent)).toBe(false);
          expect(events).toEqual(["ready", "ack", "session", "notice", "turn_ended"]);
          return;
        }
        expect(events).toEqual([
          "ready",
          "ack",
          "session",
          "notice",
          "notice",
          "assistant",
          "turn_ended",
        ]);
        expect(readFileSync(sent, "utf8")).toBe("review\n");
      } finally {
        child.kill();
        await child.exited;
        rig.dispose();
      }
    },
    15_000,
  );
}
