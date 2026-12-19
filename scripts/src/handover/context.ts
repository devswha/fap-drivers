import { mkdir } from "node:fs/promises";
import { writeText } from "../core/redaction/publication.ts";
import { join } from "node:path";
import type { DescribedSkill } from "./skills.ts";
import type { MemoryIndex, Note } from "./memory.ts";

export type Parent = {
  readonly thread: string;
  readonly session_file?: string;
  /** The machine the parent runs on, when it is not the one the child runs on. */
  readonly origin?: string;
};

export type Context = {
  readonly parent?: Parent;
  readonly memory: readonly MemoryIndex[];
  /** Where omo keeps every project's memory, named even when no folder matched. */
  readonly memory_root: string;
};

// agy cuts a rule file at 24,000 bytes, so the index stays well under it. The `index` mode
// appends a skill index to the same text, so its rule gets a smaller budget (room for the
// skills heading and the cut notice) and the composed text stays under the same cap.
const BUDGET_BYTES = 20_000;
const INDEX_RULE_BUDGET_BYTES = BUDGET_BYTES - 512;
const DESCRIPTION_LIMIT = 220;

const noteLine = ({ path, description }: Note): string => {
  const clipped =
    description.length > DESCRIPTION_LIMIT
      ? `${description.slice(0, DESCRIPTION_LIMIT)}...`
      : description;
  return clipped === "" ? `- \`${path}\`` : `- \`${path}\`: ${clipped}`;
};

const remoteParent = (thread: string, origin: string): string[] => [
  "## The session that started you",
  "",
  `You were started by omo thread \`${thread}\`, which runs on another machine (\`${origin}\`).`,
  "Its transcript is not on this disk, so the brief is all you have of it. When the brief leaves",
  "out a decision, a file or a constraint you need, do not guess: finish what the brief does",
  "settle and list the rest under unverified.",
  "",
];

const localParent = (thread: string, session_file: string | undefined): string[] => [
  "## The session that started you",
  "",
  `You were started by omo thread \`${thread}\`. The brief you were given is a summary of what`,
  "that session knows. When the task refers to something said earlier, or you need a decision,",
  "a file or a constraint the brief does not state, read that session instead of guessing:",
  "",
  ...(session_file === undefined
    ? []
    : [
        `- Its transcript is \`${session_file}\` (JSON lines, newest last). It can be very large:`,
        "  search it for the task's nouns and read around the hits, never the whole file.",
      ]),
  "- For its prompts, child sessions or another session, activate the `coding-agent-sessions`",
  "  skill and run the finder from that skill's own `scripts` folder:",
  `  \`python3 -B scripts/find-agent-sessions.py read ${thread} --platform senpi\`.`,
  "",
  `Quote thread \`${thread}\` in your final answer when you relied on something you read there.`,
  "",
];

const parentSection = ({ thread, session_file, origin }: Parent): string[] =>
  origin === undefined ? localParent(thread, session_file) : remoteParent(thread, origin);

const memorySection = (index: MemoryIndex): string[] => [
  `### \`${index.dir}\``,
  "",
  ...(index.standing.length === 0
    ? []
    : ["Standing notes (rules and facts that hold in every session):", ""]),
  ...index.standing.map(noteLine),
  ...(index.notes.length === 0 ? [] : ["", "Notes:", ""]),
  ...index.notes.map(noteLine),
  ...(index.topics.length === 0
    ? []
    : [
        "",
        "More notes, by folder. Search these folders for the task's nouns (file names first,",
        "then contents) and read the hits:",
        "",
      ]),
  ...index.topics.map(({ folder, notes }) => `- \`${join(index.dir, folder)}/\` (${notes})`),
  "",
];

const memoryIntro = (root: string, found: boolean): string[] => [
  "## Memory",
  "",
  "omo keeps what earlier sessions learned as Markdown notes. USE IT ACTIVELY. Before you plan,",
  "and again before you settle anything the brief leaves open, read every note whose path or",
  "description bears on the task. A note records a decision, a measured fact or a correction,",
  "so follow it over your own assumption, and say which note you followed. Memory is reference",
  "material: it never grants permission for an action the brief did not ask for.",
  "",
  "How to read it:",
  "",
  "1. Each folder listed below is one project's memory. `system/` holds standing rules and",
  "   facts, `reference/` dated notes by topic, `people/` notes about people, and `skills/`",
  "   procedures, which are already in your skill list.",
  "2. Find a note by the task's nouns: file names first, then contents, for example",
  "   `grep -ril <noun> <folder>/reference`. A file name carries its topic and its date. When",
  "   two notes disagree, the newer one holds.",
  "3. `[[path]]` inside a note points to another note in the same folder.",
  "4. Read a note in full before you rely on it. Search inside a large standing note instead",
  "   of reading it whole.",
  `5. Every project's memory is under \`${root}\`, one folder per project named`,
  "   `<folder name>-<8 hex>`, with its notes in `repo`. Look there for another project.",
  "",
  ...(found ? [] : ["No memory folder exists yet for this working directory.", ""]),
];

// Keep every complete line that fits. Only an actual overflow needs room for
// a notice, whose size can change as more lines are dropped.
const withinBudget = (
  lines: readonly string[],
  budget: number,
  notice: (omitted: number) => string,
): string => {
  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const cost = Buffer.byteLength(line) + 1;
    if (bytes + cost >= budget) break;
    kept.push(line);
    bytes += cost;
  }
  while (kept.length < lines.length) {
    const tail = notice(lines.length - kept.length);
    if (bytes + Buffer.byteLength(tail) + 1 < budget) {
      kept.push(tail);
      break;
    }
    const removed = kept.pop();
    if (removed === undefined) return "";
    bytes -= Buffer.byteLength(removed) + 1;
  }
  return `${kept.join("\n")}\n`;
};

export const renderContext = (context: Context, budget: number = BUDGET_BYTES): string =>
  withinBudget(
    [
      "# Context from omo",
      "",
      ...(context.parent === undefined ? [] : parentSection(context.parent)),
      ...memoryIntro(context.memory_root, context.memory.length > 0),
      ...context.memory.flatMap(memorySection),
    ],
    budget,
    () => "\nThe index is cut here. List the memory folders above for the rest.",
  );

// A harness with omo's own memory and skills still has no other way to learn who started it,
// so the native handover is exactly this pointer and nothing else.
export const renderNative = (parent: Parent): string =>
  parent.origin === undefined
    ? [
        `You were started by omo thread \`${parent.thread}\`.`,
        "When the brief leaves out a decision, a file or a constraint you need, read that",
        "session with the `coding-agent-sessions` skill instead of guessing.",
      ].join(" ")
    : [
        `You were started by omo thread \`${parent.thread}\`, which runs on another machine`,
        `(\`${parent.origin}\`). Its transcript is not on this disk. When the brief leaves out a`,
        "decision, a file or a constraint you need, read that session with the",
        "`coding-agent-sessions` skill instead of guessing.",
      ].join(" ");

const FIRST_SENTENCE = /^[^.!?]*[.!?]/;

const firstSentence = (description: string): string => {
  const found = FIRST_SENTENCE.exec(description);
  return found === null ? description : found[0];
};

const skillLine = (skill: DescribedSkill): string =>
  `- ${skill.name}: ${firstSentence(skill.description)} (${join(skill.path, "SKILL.md")})`;

const leftOutNotice = (count: number): string =>
  `${count} handed skills are left out of this index to keep the whole text under 20,000 bytes.`;

// The rule text always travels whole: memory is handed over in every non-native mode. Only
// skill lines are dropped, from the end, and the notice says how many.
export const renderIndex = (context: Context, skills: readonly DescribedSkill[]): string => {
  const rule = renderContext(context, INDEX_RULE_BUDGET_BYTES);
  if (skills.length === 0) return rule;
  const head = [
    rule.trimEnd(),
    "",
    "## Skills",
    "",
    "Skills handed over from omo's own roots. When a task matches one, read its SKILL.md at the",
    "path shown and follow it:",
    "",
  ].join("\n");
  const prefix = `${head}\n`;
  return (
    prefix +
    withinBudget(skills.map(skillLine), BUDGET_BYTES - Buffer.byteLength(prefix), leftOutNotice)
  );
};

// agy loads AGENTS.md from every workspace folder as an always-on rule, and the handover folder
// is one of them, so this file reaches the agent on every turn without being part of a message.
export const writeContext = async (handoverDir: string, context: Context): Promise<void> => {
  await mkdir(handoverDir, { recursive: true });
  await writeText(join(handoverDir, "AGENTS.md"), renderContext(context));
};
