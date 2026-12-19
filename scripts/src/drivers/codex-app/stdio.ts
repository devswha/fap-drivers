import { parseFrame } from "../../driver-kit/frames.ts";
import type { Frame } from "../../driver-kit/specs.ts";

type Output = {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
};

const replies = async (stdout: Output["stdout"], tell: (frame: Frame) => void): Promise<void> => {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stdout) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const frame = parseFrame(line);
      if (frame !== undefined) tell(frame);
    }
  }
};

const diagnosticTail = async (stderr: Output["stderr"]): Promise<string> => {
  const decoder = new TextDecoder();
  let tail = "";
  for await (const chunk of stderr) {
    tail = (tail + decoder.decode(chunk, { stream: true })).slice(-2_000);
  }
  return (tail + decoder.decode()).trim().slice(-1_000);
};

// A process exit can arrive before its last buffered reply. Drain both pipes
// from launch, and only fail unanswered queries once stdout reaches EOF.
export const observeStdio = async (
  child: Output,
  tell: (frame: Frame) => void,
): Promise<string> => {
  try {
    const [code, stderr] = await Promise.all([
      child.exited,
      diagnosticTail(child.stderr).catch(() => "stderr unavailable"),
      replies(child.stdout, tell),
    ]);
    return `codex app-server exited with code ${code}${stderr === "" ? "" : `: ${stderr}`}`;
  } catch (error) {
    return `codex app-server connection failed: ${String(error)}`;
  }
};
