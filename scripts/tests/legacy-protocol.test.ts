import { test } from "bun:test";
import { baseline, compare, logComplete } from "./characterization/baseline.ts";
import { ok } from "./support/client.ts";

type CommandParams = {
  readonly thread?: string;
  readonly params?: { readonly thread: string; readonly env_given: boolean };
  readonly env_given?: boolean;
  readonly env?: Record<string, string>;
};

const commands: readonly [readonly string[], CommandParams][] = [
  [["call", "thread_list", "--device", "local"], {}],
  [["call-forwarded", "thread_interrupt"], { thread: "<id>", env_given: false }],
  [
    ["call-forwarded", "thread_interrupt", "--envelope"],
    { params: { thread: "<id>", env_given: true }, env: { FIXTURE: "fixture-value" } },
  ],
  [["call-forwarded", "thread_interrupt"], { thread: "sample" }],
  [["call", "thread_interrupt", "--device", "local"], { thread: "sample" }],
  [["poll", "<id>", "--wait-ms", "0"], {}],
  [["events", "<id>", "--cursor", "--until-idle"], {}],
  [["harnesses"], {}],
  [["models", "listed"], {}],
  [["fleet", "--json", "--local"], {}],
  [["watch", "sample"], {}],
  [["unknown"], {}],
];

for (const [args, params] of commands) {
  const name =
    args.join(" ") + ("thread" in params && !("env_given" in params) ? " (legacy caller)" : "");
  test(name, async () => {
    const rig = baseline();
    try {
      let callArgs = args;
      let callParams = params;
      if (args.includes("sample") || args.includes("<id>") || args.includes("thread_interrupt")) {
        const made = ok(
          await rig.client.thread_create({
            harness: "echo",
            name: "sample",
            parent: "none",
            prompt: "hello",
          }),
        );
        const thread = made.thread.thread;
        await logComplete(rig.client, thread);
        callArgs = args.map((arg) => (arg === "<id>" ? thread : arg));
        if (params.thread === "<id>") callParams = { ...params, thread };
        if (params.params?.thread === "<id>")
          callParams = { ...params, params: { ...params.params, thread } };
      }
      // Keep trailing newlines, cursor order, compact JSON, stderr and exit status.
      await compare("protocol", name, await rig.cli(callArgs, callParams));
    } finally {
      await rig.dispose();
    }
  });
}
