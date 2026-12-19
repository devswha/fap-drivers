import type { ToolCall } from "../../src/device/tools-port.ts";

// The caller's thread tools, answering every call and logging it into `asked` with its op.
export const toolsWith = (asked: Record<string, unknown>[]) => {
  const answer =
    (op: string, result: object): ToolCall =>
    async (args) => {
      asked.push({ op, ...args });
      return { details: { result: { kind: "ok", ...result } } };
    };
  return {
    thread_create: answer("thread_create", {
      thread: {
        thread: "01a21400-0000-7000-8000-0000000000a1",
        status: "idle",
        device: "Build Box",
      },
    }),
    thread_send: answer("thread_send", { delivery: { kind: "started", turn_id: "3" } }),
    thread_read: answer("thread_read", { items: [], truncated: false }),
    thread_interrupt: answer("thread_interrupt", { interrupted: true }),
    thread_close: answer("thread_close", { closed: true }),
    thread_list: answer("thread_list", {
      threads: [{ thread: "01a21400-0000-7000-8000-0000000000a1", state: "idle" }],
    }),
  };
};
