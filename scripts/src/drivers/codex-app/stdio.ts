import { parseFrame } from "../../driver-kit/frames.ts";
import type { Frame } from "../../driver-kit/specs.ts";

type Output = {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
};

export const observeStdio = (child: Output, tell: (frame: Frame) => void): Promise<string> => {
  void (async () => {
    let rest = "";
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const frame = parseFrame(line);
        if (frame !== undefined) tell(frame);
      }
    }
  })();
  return child.exited.then(async (code) => {
    const stderr = (await new Response(child.stderr).text()).trim().slice(-1_000);
    return `codex app-server exited with code ${code}${stderr === "" ? "" : `: ${stderr}`}`;
  });
};
