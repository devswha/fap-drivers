import { conforms, problems, s, type Schema } from "../../../vendor/surface/index.ts";
import { ToolFailed } from "./mcp.ts";

// The shapes this driver reads from T3 Code's tool answers, as measured on 0.1.13. Only the fields
// the driver uses are named; T3 may add fields freely. An answer that does not fit is a ToolFailed
// with code `unexpected_answer`, never a guess.

const text = { type: "string" } as const;
const maybeText = { anyOf: [{ type: "string" }, { type: "null" }] } as const;
const count = { type: "number" } as const;
const object = (required: readonly string[], properties: Readonly<Record<string, unknown>>) => ({
  type: "object",
  required,
  properties,
});

export type ModelOption = { readonly id: string; readonly values: readonly unknown[] };
export type ListedModel = {
  readonly id: string;
  readonly label?: string;
  readonly options?: readonly ModelOption[];
};
export type Provider = {
  readonly providerInstanceId: string;
  readonly displayName?: string | null;
  readonly models: readonly ListedModel[];
  readonly omittedModels?: number;
  readonly runtimeModes?: readonly string[];
  readonly constraints: readonly string[];
};
export type Capabilities = {
  readonly runtimeMode: string;
  readonly providers: readonly Provider[];
};

const option = object(["id", "values"], { id: text, values: { type: "array" } });
const model = object(["id"], { id: text, label: text, options: { type: "array", items: option } });
const provider = object(["providerInstanceId", "models", "constraints"], {
  providerInstanceId: text,
  models: { type: "array", items: model },
  omittedModels: count,
  runtimeModes: { type: "array", items: text },
  constraints: { type: "array", items: text },
});
export const CAPABILITIES = s.json<Capabilities>(
  object(["runtimeMode", "providers"], {
    runtimeMode: text,
    providers: { type: "array", items: provider },
  }),
);

export type Project = {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
};
const project = object(["id", "title", "workspaceRoot"], {
  id: text,
  title: text,
  workspaceRoot: text,
});
export const PROJECT = s.json<Project>(project);
export const PROJECTS = s.json<{
  readonly projects: readonly Project[];
  readonly nextCursor: number | null;
}>(
  object(["projects"], {
    projects: { type: "array", items: project },
    nextCursor: { anyOf: [count, { type: "null" }] },
  }),
);

export type Started = {
  readonly threadId: string;
  readonly runId: string | null;
  readonly link?: string | null;
  readonly status?: string | null;
  readonly delivery?: string;
};
export const STARTED = s.json<Started>(
  object(["threadId", "runId"], {
    threadId: text,
    runId: maybeText,
    link: maybeText,
    status: maybeText,
    delivery: text,
  }),
);

export type Waited = {
  readonly threadId: string;
  readonly runId: string | null;
  readonly status: string;
  readonly timedOut: boolean;
  readonly output?: unknown;
};
export const WAITED = s.json<Waited>(
  object(["threadId", "runId", "status", "timedOut"], {
    threadId: text,
    runId: maybeText,
    status: text,
    timedOut: { type: "boolean" },
  }),
);

export type Item = {
  readonly position: number;
  readonly itemId: string;
  readonly runId: string | null;
  readonly type: string;
  readonly status: string;
  readonly title: string | null;
  readonly text: string | null;
  readonly nextTextOffset?: number | null;
};
export type ThreadView = {
  readonly threadId: string;
  readonly title: string;
  readonly status: string;
  readonly link?: string | null;
  readonly activeRunId?: string | null;
  readonly pendingRequestCount?: number;
  readonly providerInstanceId?: string;
  readonly model?: string;
  readonly runtimeMode?: string;
};
export type Run = { readonly runId: string; readonly status: string };
export type Read = {
  readonly thread: ThreadView;
  readonly recentRuns?: readonly Run[];
  readonly items: readonly Item[];
  readonly nextPosition: number | null;
  readonly hasMore: boolean;
};
const item = object(["position", "itemId", "runId", "type", "status"], {
  position: count,
  itemId: text,
  runId: maybeText,
  type: text,
  status: text,
  title: maybeText,
  text: maybeText,
});
export const READ = s.json<Read>(
  object(["thread", "items", "hasMore"], {
    thread: object(["threadId", "status"], { threadId: text, status: text, title: text }),
    recentRuns: {
      type: "array",
      items: object(["runId", "status"], { runId: text, status: text }),
    },
    items: { type: "array", items: item },
    nextPosition: { anyOf: [count, { type: "null" }] },
    hasMore: { type: "boolean" },
  }),
);

/** T3 reads and writes a model's options as a list of `{ id, value }`, never as an object. */
export type SelectedOption = { readonly id: string; readonly value: unknown };
export type Selection = {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: readonly SelectedOption[];
};
export type Configured = { readonly modelSelection: Selection; readonly runtimeMode: string };
export const CONFIGURED = s.json<Configured>(
  object(["modelSelection", "runtimeMode"], {
    modelSelection: object(["instanceId", "model"], {
      instanceId: text,
      model: text,
      options: { type: "array", items: object(["id"], { id: text }) },
    }),
    runtimeMode: text,
  }),
);

export const FORKED = s.json<{ readonly targetThreadId: string }>(
  object(["targetThreadId"], { targetThreadId: text }),
);
export const INTERRUPTED = s.json<{ readonly runId: string | null; readonly status: string }>(
  object(["runId", "status"], { runId: maybeText, status: text }),
);
export const ANY = s.json<Readonly<Record<string, unknown>>>({ type: "object" });

export type Question = {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly options?: readonly { readonly label: string; readonly value?: string }[];
};
export const PENDING = s.json<{ readonly requestIds: readonly string[] }>(
  object(["requestIds"], { requestIds: { type: "array", items: text } }),
);
export const QUESTIONS = s.json<{
  readonly requestId: string;
  readonly questions: readonly Question[];
}>(
  object(["requestId", "questions"], {
    requestId: text,
    questions: { type: "array", items: object(["id", "question"], { id: text, question: text }) },
  }),
);

/** The answer as `schema` types it, or a ToolFailed naming what did not fit. */
export const checked = <T>(tool: string, schema: Schema<T>, value: unknown): T => {
  if (conforms(schema, value)) return value;
  const found = problems(schema.json, value).slice(0, 3).join("; ");
  throw new ToolFailed(tool, "unexpected_answer", found);
};
