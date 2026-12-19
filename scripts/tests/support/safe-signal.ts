export const safeSignal = (
  pid: number,
  signal: NodeJS.Signals | 0,
  scope: "process" | "group" = "process",
): boolean => {
  if (!Number.isInteger(pid) || pid <= 1) throw new RangeError(`unsafe signal PID: ${pid}`);
  return process.kill(scope === "group" ? -pid : pid, signal);
};

if (import.meta.main) {
  const [, , pid, signal] = process.argv;
  if (signal !== "SIGSTOP" && signal !== "SIGTERM") throw new Error(`unexpected signal: ${signal}`);
  safeSignal(Number(pid), signal);
}
