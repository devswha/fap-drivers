// Wait for the exit of a process owned by another parent without trying to reap it.
export const exitedPid = async (pid: number) => {
  const script = `import os,select,sys
p=int(sys.argv[1])
try:
 if hasattr(os,'pidfd_open'):
  fd=os.pidfd_open(p); assert select.select([fd],[],[],20)[0]
 else:
  k=select.kqueue(); e=select.kevent(p,filter=select.KQ_FILTER_PROC,flags=select.KQ_EV_ADD,fflags=select.KQ_NOTE_EXIT); assert k.control([e],1,20)
except ProcessLookupError: pass`;
  const proc = Bun.spawn(["python3", "-c", script, String(pid)], {
    env: process.env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
    timeout: 25_000,
  });
  if ((await proc.exited) !== 0) throw new Error(`no exit for pid ${pid}`);
};
