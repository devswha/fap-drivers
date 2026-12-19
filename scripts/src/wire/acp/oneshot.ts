import { signalGroup } from "../../core/child.ts";
import { isRecord, type Json } from "../../core/files.ts";
import { Refusal } from "../../core/result.ts";
import type { AcpVersion } from "./capabilities.ts";
import { isReplyTo, request } from "./jsonrpc.ts";
import { initializeParams } from "./negotiate.ts";

// A short-lived agent for what needs no runner: `initialize`, then each request in order, every
// answer kept, and the child ended with its whole group. The probe asks `initialize` alone; a
// fork and a model list ask one request more.

const ONESHOT_MS = 20_000;
// How long an agent that answered everything may take to write what it holds before it is ended.
const END_GRACE_MS = 2_000;

export type OneshotCommand = {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
};

export type OneshotCall = { readonly method: string; readonly params: Json };

export type OneshotOptions = {
  /** The bound on the whole exchange; a sign-in that waits for a person takes a longer one. */
  readonly timeout_ms?: number;
};

// An agent that answers an error refuses the call: one it does not serve (-32601) is unsupported.
const refused = (method: string, error: Json): Refusal => {
  const code = typeof error["code"] === "number" ? error["code"] : undefined;
  const message = typeof error["message"] === "string" ? error["message"] : "an error";
  return new Refusal(
    code === -32601 ? "unsupported" : "harness_unavailable",
    `The agent answered ${method} with ${message}.`,
    {
      details: {
        reason: code === -32601 ? "method_not_found" : "agent_refused",
        method,
        acp_code: code,
      },
    },
  );
};

const parseFrame = (line: string): Json | undefined => {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

/** The results of `initialize` and of each call, in order; an error answer or no answer refuses. */
export const oneshot = async (
  command: OneshotCommand,
  version: AcpVersion,
  cwd: string,
  calls: readonly OneshotCall[] = [],
  options: OneshotOptions = {},
): Promise<readonly Json[]> => {
  const child = Bun.spawn([...command.argv], {
    cwd,
    env: command.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const bound = options.timeout_ms ?? ONESHOT_MS;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    signalGroup(child.pid, "SIGKILL");
  }, bound);
  const steps: OneshotCall[] = [
    { method: "initialize", params: initializeParams(version) },
    ...calls,
  ];
  const results: Json[] = [];
  const send = async (at: number): Promise<void> => {
    const step = steps[at];
    if (step === undefined) return;
    await child.stdin.write(
      `${JSON.stringify(request(`oneshot-${at}`, step.method, step.params))}\n`,
    );
    await child.stdin.flush();
  };
  try {
    await send(0);
    let buffered = "";
    for await (const bytes of child.stdout) {
      buffered += new TextDecoder().decode(bytes);
      for (let newline = buffered.indexOf("\n"); newline !== -1; newline = buffered.indexOf("\n")) {
        const frame = parseFrame(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        const at = results.length;
        if (frame === undefined || !isReplyTo(frame, `oneshot-${at}`)) continue;
        const error = frame["error"];
        if (isRecord(error)) throw refused(steps[at]?.method ?? "a request", error);
        results.push(isRecord(frame["result"]) ? frame["result"] : {});
        if (results.length === steps.length) {
          // Answered: its input closes, and it has a moment to write what it holds.
          await child.stdin.end();
          await Promise.race([child.exited, Bun.sleep(END_GRACE_MS)]);
          return results;
        }
        await send(results.length);
      }
    }
    const method = steps[results.length]?.method ?? "a request";
    if (timedOut)
      throw new Refusal(
        "harness_unavailable",
        `The agent did not answer ${method}: timed out after ${bound / 1000} s.`,
        {
          details: { reason: "timed_out", method, timeout_ms: bound },
        },
      );
    const said = (await new Response(child.stderr).text()).trim().split("\n").slice(-3).join(" ");
    throw new Refusal(
      "harness_unavailable",
      `The agent ended without answering ${method}${said === "" ? "" : `: ${said}`}.`,
      { details: { reason: "agent_ended", method } },
    );
  } finally {
    clearTimeout(timer);
    signalGroup(child.pid, "SIGKILL");
  }
};
