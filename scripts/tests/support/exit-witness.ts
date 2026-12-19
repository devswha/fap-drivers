// Observe a process owned by another parent without reaping it. An action that
// can end the process must run only after the kernel accepted the registration.
export const exitedPid = async (pid: number, onArmed?: () => void): Promise<void> => {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("invalid witness pid");
  const script = `import os,select,sys
p=int(sys.argv[1])
linux=hasattr(os,'pidfd_open')
try:
 if linux:
  fd=os.pidfd_open(p)
 else:
  k=select.kqueue()
  e=select.kevent(p,filter=select.KQ_FILTER_PROC,flags=select.KQ_EV_ADD,fflags=select.KQ_NOTE_EXIT)
  k.control([e],0,0)
except ProcessLookupError:
 sys.exit(0)
os.write(1,b'armed')
os.close(1)
if linux:
 ready=select.select([fd],[],[],20)[0]
else:
 ready=k.control([],1,20)
if not ready: sys.exit(1)`;
  const proc = Bun.spawn(["python3", "-c", script, String(pid)], {
    env: process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 25_000,
  });
  try {
    const ready = await new Response(proc.stdout).text();
    if (ready === "armed") onArmed?.();
    if ((await proc.exited) !== 0) throw new Error(`no exit for pid ${pid}`);
    if (onArmed !== undefined && ready !== "armed") throw new Error(`not armed for pid ${pid}`);
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    await proc.exited;
  }
};
