import { join } from "node:path";
import { appendTextSync } from "../redaction/publication.ts";
import { lineRedactor } from "../redaction/redact.ts";

// The launcher discards native fd 2 from process start. Only this writer opens the durable log.
export const guardRunnerLog = (values: readonly string[], threadDir: string): void => {
  if (!values.some((value) => value !== "")) return;
  const log = join(threadDir, "runner.log");
  const masked = lineRedactor(values);
  const decoder = new TextDecoder();
  const write = (text: string): void => {
    const out = masked.push(text);
    if (out !== "") appendTextSync(log, out);
  };
  const flush = (): void => {
    const rest = masked.push(decoder.decode()) + masked.end();
    if (rest !== "") appendTextSync(log, rest);
  };
  const say = (...args: unknown[]): void => {
    write(`${args.map((arg) => (typeof arg === "string" ? arg : Bun.inspect(arg))).join(" ")}\n`);
  };
  console.error = say;
  console.warn = say;
  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    write(
      typeof chunk === "string"
        ? decoder.decode() + chunk
        : decoder.decode(chunk, { stream: true }),
    );
    return true;
  };
  process.on("exit", flush);
  const fatal = (error: unknown): void => {
    write(`${error instanceof Error ? (error.stack ?? error.message) : Bun.inspect(error)}\n`);
    flush();
    process.exit(1);
  };
  process.on("uncaughtException", fatal);
  process.on("unhandledRejection", fatal);
};
