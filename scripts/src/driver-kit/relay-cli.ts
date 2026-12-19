import type { Env, TurnIo } from "./contract.ts";
import { SCRUB, typedOf, type Answer } from "./relay-sdk.ts";
import { childEnv } from "../core/env-secrets/env.ts";
import { isRecord } from "../core/disk/files.ts";

// The one relay step left on the omo CLI: opening a session with the thread's extra arguments.
// The thread SDK's `create` takes no free arguments, so `omo remote open ... <extra_args>` opens
// that session until it does (missing SDK capability reported on
// code-yeongyu/oh-my-openagent#14943). It runs through the core, which owns the process, and its
// answer is the same typed result the SDK's `create` gives.

const parseDocument = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

export type CliPlace = { readonly binary: string; readonly cwd: string; readonly env: Env };

export const openOnCli = async (
  io: TurnIo,
  place: CliPlace,
  args: readonly string[],
): Promise<Answer> => {
  const child = io.spawn({
    argv: [place.binary, ...args],
    scope: "conversation",
    cwd: place.cwd,
    env: childEnv(place.env, { scrub: SCRUB }),
    stdin: { kind: "ignore" },
  });
  const lines: string[] = [];
  for await (const line of child.lines) lines.push(line);
  const exit = await child.exited;
  const json = parseDocument(lines.join("\n"));
  if (isRecord(json)) return typedOf(json);
  return {
    kind: "error",
    error: {
      code: "harness_unavailable",
      message: `omo remote open exited ${exit.code ?? exit.signal ?? "?"} with no answer`,
    },
  };
};
