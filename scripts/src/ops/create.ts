import { checkList } from "../core/checks/check-spec.ts";
import { parseContent, promptOf } from "../core/content/content.ts";
import type { Json } from "../core/disk/files.ts";
import { serversOf } from "../core/env-secrets/mcp-servers.ts";
import { parseOrigin } from "../core/thread-store/origin.ts";
import { threadPrompt } from "../core/content/system-prompt.ts";
import { REQUESTS_TAKES, requestsSetting } from "../core/thread-store/request-setting.ts";
import { Refusal } from "../core/primitives/result.ts";
import { selecting } from "../core/process/writers.ts";
import { normalWrite } from "../core/create/writes.ts";
import { define } from "./define.ts";
import { inputs } from "./fields.ts";
import { accepted, parseInput } from "./parse.ts";

// The machine is chosen before the harness, on the client the call is made on, so a create that
// still names one is told where the name goes. An origin is read as a stored one is.
const createParams = (json: Json) => {
  if ("device" in json) {
    throw new Refusal("invalid_arguments", "thread_create takes no device parameter.", {
      next_action: "Call device(name).thread_create.",
      details: { unknown: ["device"], accepted: accepted(inputs.thread_create) },
    });
  }
  const { writes, ...given } = parseInput(inputs.thread_create, json);
  // The servers arrive with their secrets already taken out (ops/define.ts): names, not strings.
  serversOf(given);
  if (given.system_prompt !== undefined) threadPrompt(given.system_prompt);
  const params =
    given.content === undefined ? given : { ...given, content: parseContent(given.content) };
  // Attachments are checked to be files only where the thread runs (core/create/create.ts).
  promptOf("prompt", params.prompt, params.content, params.attachments, false);
  if (params.checks !== undefined) checkList(params.checks);
  if (params.requests !== undefined && requestsSetting(params.requests) === undefined)
    throw new Refusal("invalid_arguments", `requests must be ${REQUESTS_TAKES}.`, {
      details: { field: "requests" },
    });
  const parsed =
    params.origin === undefined ? params : { ...params, origin: parseOrigin(params.origin) };
  return writes === undefined || writes.length === 0
    ? parsed
    : { ...parsed, writes: normalWrites(writes) };
};

// Resources are compared as normalWrite spells them; one that is empty after that names nothing.
const normalWrites = (writes: readonly string[]): string[] => {
  const normal = writes.map(normalWrite);
  if (normal.includes("")) {
    throw new Refusal("invalid_arguments", "writes must name resources, not empty strings.", {
      next_action: "Pass each PR ref, branch or file path as a non-empty string.",
    });
  }
  return [...new Set(normal)];
};

export const createOp = () =>
  define(
    {
      name: "thread_create",
      description: "Create a thread.",
      input: inputs.thread_create,
      parse: createParams,
      access: "operate",
      retry: "write",
      mutation: "create",
      carries: "both",
      internal: false,
      secrets: "mcp_servers",
    },
    ({ settings, name, runtime }, params) =>
      selecting(
        settings.stateDir,
        async () => {
          const place = await runtime.createMachine(settings, name);
          const placement = place.machine;
          return runtime.createThread(
            { ...settings, createPlace: place },
            params,
            placement.kind === "here" ? undefined : (placement.reach ?? placement.name),
          );
        },
        true,
      ),
  );
