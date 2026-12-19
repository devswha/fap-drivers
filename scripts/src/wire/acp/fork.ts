import { asText, isRecord } from "../../core/files.ts";
import type { Model, SessionRef, ThreadContext } from "../../driver/contract.ts";
import type { AcpVersion } from "./capabilities.ts";
import { oneshot, type OneshotCommand } from "./oneshot.ts";
import { openingParams } from "./opening.ts";

// What a surface asks its agent without a runner, each on a short-lived agent: a fork copies the
// source thread's session (`session/fork`) and the copy is the new thread's session; the model
// list is the values of the agent's model option (`session/options`), with no session opened.

export const forkSession = async (
  command: OneshotCommand,
  version: AcpVersion,
  source: ThreadContext,
): Promise<SessionRef> => {
  const sessionId = source.session?.id;
  if (sessionId === undefined) throw new Error("the source thread has no session to fork yet");
  const [, forked] = await oneshot(command, version, source.cwd, [
    { method: "session/fork", params: { sessionId, ...(await openingParams(source, version)) } },
  ]);
  const id = asText(forked?.["sessionId"]);
  if (id === undefined) throw new Error("session/fork answered no sessionId");
  return { id };
};

export const optionModels = async (
  command: OneshotCommand,
  version: AcpVersion,
  cwd: string,
): Promise<readonly Model[]> => {
  const [, answered] = await oneshot(command, version, cwd, [
    { method: "session/options", params: { cwd } },
  ]);
  const options = Array.isArray(answered?.["configOptions"]) ? answered["configOptions"] : [];
  const model = options.filter(isRecord).find((option) => option["category"] === "model");
  const values = Array.isArray(model?.["options"]) ? model["options"].filter(isRecord) : [];
  // `default` sets nothing and leaves the agent its own choice, so it is always one to run.
  const listed = values.flatMap((value) => {
    const id = asText(value["value"]);
    if (id === undefined) return [];
    const label = asText(value["name"]);
    return [label === undefined ? { id } : { id, label }];
  });
  return [{ id: "default", label: "The agent's own choice" }, ...listed];
};
