import type { Preset } from "../../driver-kit/capabilities.ts";
import { approvalNotice, decide, type ApprovalKind } from "../../driver-kit/approvals.ts";
import type { HarnessEvent } from "../../driver-kit/contract.ts";
import type { SdkOptions, SdkPermission } from "./load.ts";

const COMMAND_TOOLS = new Set(["Bash", "BashOutput", "KillShell", "PowerShell"]);
const FILE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

export const approvalKind = (tool: string): ApprovalKind => {
  if (tool === "AskUserQuestion") return "question";
  if (tool === "ExitPlanMode") return "permission";
  if (COMMAND_TOOLS.has(tool)) return "command";
  if (FILE_TOOLS.has(tool)) return "file_change";
  return "other";
};

// Claude Code asks through `canUseTool` whatever its permission mode did not settle. A runner
// has no human, so the thread's preset answers at once and the turn never waits.
export const toolAnswerer =
  (preset: Preset, emit: (event: HarnessEvent) => void): NonNullable<SdkOptions["canUseTool"]> =>
  (tool, input) => {
    const kind = approvalKind(tool);
    const decision = decide(preset, kind);
    const notice = approvalNotice(preset, kind, decision);
    emit({ type: "notice", text: notice });
    const answer: SdkPermission =
      decision === "allow"
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: `${notice} for ${tool}: this runner has no human to ask` };
    return Promise.resolve(answer);
  };
