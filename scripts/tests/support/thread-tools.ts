export const FIXTURE_DEVICE = "00000000000040008000000000000001";
import type { ThreadTools, ToolCall } from "../../src/device/tools-port.ts";

// The caller's thread tools, answering every call and logging it into `asked` with its op.
export const toolsWith = (asked: Record<string, unknown>[]) => {
  const answer =
    (op: string, result: object): ToolCall =>
    async (args) => {
      asked.push({ op, ...args });
      return { details: { result: { kind: "ok", ...result } } };
    };
  return {
    callById: exactFixture(),
    thread_create: async (args: Readonly<Record<string, unknown>>) =>
      answer("thread_create", {
        thread: {
          thread: "01a21400-0000-7000-8000-0000000000a1",
          status: "idle",
          device:
            typeof args["device"] === "string" && /^[a-f0-9]{32}$/.test(args["device"])
              ? args["device"]
              : FIXTURE_DEVICE,
        },
      })(args),
    thread_send: answer("thread_send", { delivery: { kind: "started", turn_id: "3" } }),
    thread_read: (args: Readonly<Record<string, unknown>>) =>
      answer("thread_read", { thread: args["thread"], items: [], truncated: false })(args),
    thread_interrupt: answer("thread_interrupt", { interrupted: true }),
    thread_close: answer("thread_close", { closed: true }),
    thread_list: answer("thread_list", {
      threads: [{ thread: "01a21400-0000-7000-8000-0000000000a1", state: "idle" }],
    }),
  };
};

// The fixture's addressed methods use an already-selected record, not a title resolver.
export const exactFixture = () =>
  async function (this: ThreadTools, args: Readonly<Record<string, unknown>>) {
    const { op, device: _device, ...bound } = args;
    const call = Object.entries(this).find(([key]) => key === op && key !== "callById")?.[1];
    if (!call)
      return {
        details: {
          result: { kind: "error", error: { code: "unsupported", message: "No fixture method" } },
        },
      };
    return call(bound);
  };
