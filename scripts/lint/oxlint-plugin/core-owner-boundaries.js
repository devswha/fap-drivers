import { importVisitors, projectPath } from "./import-targets.js";

// core/ is split into folders, each owning one decision (issue #5). The folders are ordered: a
// file may import its own folder, and only the public files of a folder earlier in this list, so
// the folder graph has no cycle. A file another owner needs is made public here, by decision.
const OWNERS = [
  ["primitives", ["clock.ts", "host-names.ts", "http.ts", "ids.ts", "result.ts"]],
  ["redaction", ["publication.ts", "redact.ts", "secret-parts.ts"]],
  ["disk", ["files.ts", "tail.ts"]],
  ["content", ["content.ts", "sender.ts", "strict-schema.ts", "structured.ts", "system-prompt.ts"]],
  [
    "env-secrets",
    [
      "access.ts",
      "env-check.ts",
      "env-constraints.ts",
      "env.ts",
      "folders.ts",
      "machine-env.ts",
      "mcp-servers.ts",
    ],
  ],
  [
    "process",
    [
      "child.ts",
      "group-ending.ts",
      "lock.ts",
      "process-identity.ts",
      "seat.ts",
      "watchers.ts",
      "writer-ledger.ts",
      "writers.ts",
    ],
  ],
  ["checks", ["check-exec.ts", "check-spec.ts", "checks.ts"]],
  [
    "thread-store",
    [
      "failures.ts",
      "inbox-bell.ts",
      "origin.ts",
      "request-setting.ts",
      "slots.ts",
      "steers.ts",
      "store.ts",
      "subagent-link.ts",
      "target.ts",
      "turns.ts",
    ],
  ],
  [
    "events",
    [
      "events.ts",
      "narrate.ts",
      "progress.ts",
      "request-digest.ts",
      "shown.ts",
      "subagent.ts",
      "transcript.ts",
      "vocabulary.ts",
    ],
  ],
  ["views", ["view-codec.ts", "views.ts"]],
  ["receipts", ["idempotency.ts", "keyed.ts", "operation.ts", "receipts.ts"]],
  ["subagents", ["holder.ts", "lineage.ts", "subagents.ts"]],
  ["drivers", ["context.ts", "drivers.ts"]],
  ["requests", ["controls.ts", "request-log.ts"]],
  ["fleet", ["hc-client.ts", "hc-socket.ts"]],
  ["turn-runner", ["first-message.ts", "launch.ts", "observe-work.ts"]],
  ["calls", ["handed.ts", "send.ts"]],
  ["create", []],
];
const rank = new Map(OWNERS.map(([owner], index) => [owner, index]));
const exported = new Map(OWNERS.map(([owner, files]) => [owner, new Set(files)]));

// `src/core/<owner>/<file>` as its owner and file; anything else under src/core/ has no owner.
const placeOf = (path) => {
  const match = /^src\/core\/(?:([^/]+)\/)?([^/]+)$/.exec(path);
  return match === null ? undefined : { owner: match[1], file: match[2] };
};

const refusal = (from, to) => {
  if (to.owner === undefined || !rank.has(to.owner))
    return `${to.file} is in no owner folder of core/.`;
  if (to.owner === from.owner) return undefined;
  if (rank.get(to.owner) > rank.get(from.owner))
    return `core/${from.owner} comes before core/${to.owner}, so it may not import it.`;
  if (!exported.get(to.owner).has(to.file)) return `${to.file} is private to core/${to.owner}.`;
  return undefined;
};

export default {
  meta: {
    type: "problem",
    docs: { description: "Keep each core/ owner folder behind its public files, in one order." },
    schema: [],
  },
  create(context) {
    const from = placeOf(projectPath(context.filename));
    if (from === undefined) return {};
    if (from.owner === undefined || !rank.has(from.owner))
      return {
        Program: (node) =>
          context.report({ node, message: "Every core/ file sits in an owner folder." }),
      };
    return importVisitors(context, {
      onTarget: (node, _specifier, path) => {
        const to = placeOf(path);
        const message = to === undefined ? undefined : refusal(from, to);
        if (message !== undefined) context.report({ node, message });
      },
      onComputed: (node) =>
        context.report({
          node,
          message: "Import a core/ file by a specifier written out, not one computed here.",
        }),
    });
  },
};
