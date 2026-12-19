import type { Level, Preset } from "../../driver-kit/capabilities.ts";
import type { SessionRef, ThreadContext } from "../../driver-kit/contract.ts";
import { isRecord } from "../../core/disk/files.ts";
import { assertNever } from "../../core/primitives/result.ts";
import type { SdkEffort, SdkOptions } from "./load.ts";

const EFFORTS: readonly SdkEffort[] = ["low", "medium", "high", "xhigh", "max"];

export const effortOf = (level: Level | undefined): SdkEffort | undefined =>
  EFFORTS.find((effort) => effort === level);

const permissionOptions = (
  preset: Preset,
): Pick<SdkOptions, "permissionMode" | "allowDangerouslySkipPermissions"> => {
  switch (preset) {
    case "full-access":
      return { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true };
    case "auto":
      return { permissionMode: "auto" };
    case "accept-edits":
      return { permissionMode: "acceptEdits" };
    // Plan mode is no gate: measured, it ran `mkdir` without asking. In the default mode every
    // call Claude Code cannot prove read-only reaches canUseTool, where the table declines it.
    case "read-only":
      return { permissionMode: "default" };
    default:
      return assertNever(preset);
  }
};

// `extra_args` are command-line words; the SDK takes them as flag names with a value or null.
export const extraArgsOf = (words: readonly string[]): Record<string, string | null> => {
  const flags: Record<string, string | null> = {};
  words.forEach((word, at) => {
    if (!word.startsWith("--")) return;
    const value = words[at + 1];
    flags[word.slice(2)] = value === undefined || value.startsWith("--") ? null : value;
  });
  return flags;
};

// The thread env is handed over whole: the SDK gives Claude Code exactly this environment. A
// resumed session does not keep the appendix of the launch that created it, so the context goes
// on every launch, as in print mode.
export const sdkOptions = (
  thread: ThreadContext,
  ref: SessionRef | undefined,
  executable: string | undefined,
): SdkOptions => {
  const effort = effortOf(thread.reasoning);
  const schema = thread.json_schema;
  return {
    cwd: thread.cwd,
    env: { ...thread.env },
    model: thread.model,
    additionalDirectories: [...thread.add_dirs],
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      ...(thread.context === undefined ? {} : { append: thread.context }),
    },
    ...permissionOptions(thread.preset),
    // A subagent's text and thinking come back tagged with its tool call, so the child has them.
    forwardSubagentText: true,
    ...(effort === undefined ? {} : { effort }),
    ...(ref === undefined ? {} : { resume: ref.id }),
    ...(isRecord(schema) ? { outputFormat: { type: "json_schema", schema: { ...schema } } } : {}),
    ...(executable === undefined ? {} : { pathToClaudeCodeExecutable: executable }),
    ...(thread.extra_args.length === 0 ? {} : { extraArgs: extraArgsOf(thread.extra_args) }),
  };
};
