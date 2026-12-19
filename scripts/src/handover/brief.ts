import { ruleLine, RULES } from "../lane/rules.ts";

export type Brief = {
  /** What to build, in one or two sentences. Rendered last, after everything it depends on. */
  readonly goal: string;
  /** Facts the child cannot derive: the product, the stack, where things live, what exists. */
  readonly context?: string;
  /** The design you settled: types, props, API shapes, state, file layout. The child builds to it. */
  readonly contract?: string;
  readonly files?: {
    readonly edit?: readonly string[];
    readonly read?: readonly string[];
    readonly forbidden?: readonly string[];
  };
  readonly constraints?: readonly string[];
  /** Commands that must exit 0 before the child may finish. */
  readonly verify?: readonly string[];
  readonly visual?: {
    readonly url: string;
    readonly out_dir: string;
    readonly widths?: readonly number[];
  };
  /** Acceptance criteria you will check yourself afterwards. */
  readonly done?: readonly string[];
  /** The id of the task this child works, so its report and its result name the same task. */
  readonly task?: string;
  /** Which try at the task this is: 1 for the first, higher after a retry. */
  readonly attempt?: number;
  /** What must be finished before the work that depends on it starts. */
  readonly waits_for?: readonly string[];
  /** What is already done or installed and must be reused, not redone. */
  readonly reuse?: readonly string[];
  /** Where the child reports, and the file it writes its result into. */
  readonly report?: { readonly to: string; readonly result_file?: string };
};

const DEFAULT_WIDTHS = [390, 1440];

const tagged = (tag: string, lines: readonly string[]): string[] =>
  lines.length === 0 ? [] : [`<${tag}>`, ...lines, `</${tag}>`, ""];

const bullets = (items: readonly string[] | undefined): string[] =>
  (items ?? []).map((item) => `- ${item}`);

const labelled = (label: string, items: readonly string[] | undefined): string[] =>
  items === undefined || items.length === 0 ? [] : [`${label}: ${items.join(", ")}`];

const lane = (brief: Brief): string[] => [
  ...(brief.task === undefined ? [] : [`Task: ${brief.task}`]),
  ...(brief.attempt === undefined ? [] : [`Attempt: ${brief.attempt}`]),
];

const led = (lead: string, items: readonly string[] | undefined): string[] =>
  items === undefined || items.length === 0 ? [] : [lead, ...bullets(items)];

const result = ({ report }: Brief): string[] =>
  report === undefined
    ? []
    : [
        `Report to: ${report.to}`,
        ...(report.result_file === undefined
          ? []
          : [`Write the same final report into ${report.result_file}.`]),
      ];

const verification = (brief: Brief): string[] => {
  const commands = bullets(brief.verify);
  const { visual } = brief;
  return [
    ...(commands.length === 0
      ? []
      : ["Run each command from the working directory. Every one must exit 0:", ...commands]),
    ...(visual === undefined
      ? []
      : [
          `Open ${visual.url} at these viewport widths: ${(visual.widths ?? DEFAULT_WIDTHS).join(", ")} px.`,
          `Save one full-page PNG per width into ${visual.out_dir} and look at each one before you finish.`,
        ]),
  ];
};

const rules = (brief: Brief): string[] => {
  const scoped = (brief.files?.edit?.length ?? 0) > 0;
  const checked = verification(brief).length > 0;
  const numbered = [
    ...(brief.contract === undefined
      ? []
      : [
          "The contract is settled. Build exactly to it. Where it cannot be met or leaves a decision open, stop and report that under deviations. Do not redesign it.",
        ]),
    ...(scoped ? ["Change only the files listed under Edit only."] : []),
    ...(checked
      ? [
          "Before you finish, run everything under verification and fix what fails. Report each command with the exit code you observed. A check you did not run goes under unverified, never under passed.",
        ]
      : []),
    "End with: the files you changed, each command with its exit code, screenshot paths, every deviation from the contract, and what you could not verify.",
  ].map((rule, index) => `${index + 1}. ${rule}`);
  // A lane brief (one that names its task) carries the standing rules lane_send attaches, by the
  // same ids, so a report can cite them; a plain brief renders as it always did.
  return brief.task === undefined ? numbered : [...numbered, "", ...RULES.map(ruleLine)];
};

/**
 * Renders a brief the way Google's prompt guidance asks for long prompts: the material first, in
 * one tag style, and the task and its rules at the very end.
 */
export const brief = (input: Brief): string =>
  [
    ...tagged("lane", lane(input)),
    ...tagged(
      "waits_for",
      led("Wait for these before the work that depends on them:", input.waits_for),
    ),
    ...tagged("reuse", led("Reuse these instead of redoing them:", input.reuse)),
    ...tagged("context", input.context === undefined ? [] : [input.context.trim()]),
    ...tagged("contract", input.contract === undefined ? [] : [input.contract.trim()]),
    ...tagged("files", [
      ...labelled("Edit only", input.files?.edit),
      ...labelled("Read for reference", input.files?.read),
      ...labelled("Leave untouched", input.files?.forbidden),
    ]),
    ...tagged("constraints", bullets(input.constraints)),
    ...tagged("verification", verification(input)),
    ...tagged("acceptance", bullets(input.done)),
    ...tagged("result", result(input)),
    ...tagged("task", [input.goal.trim()]),
    ...tagged("rules", rules(input)),
  ]
    .join("\n")
    .trimEnd();
