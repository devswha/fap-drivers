import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Refusal } from "../src/core/primitives/result.ts";
import { renderContext, renderIndex, writeContext } from "../src/handover/context.ts";
import {
  buildHandover,
  type Handed,
  type HandoverInput,
  type HandoverMode,
} from "../src/handover/build.ts";

const OWN = ["omo-harness", "omo-agy"];

let base: string;
let skillRoot: string;
let memoryRoot: string;
let workspace: string;
let home: string;
let threadDir: string;

const addSkill = (name: string, description: string, withFrontmatter = true): string => {
  const dir = join(skillRoot, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    withFrontmatter
      ? `---\nname: ${name}\ndescription: ${description}\n---\n\nThe skill body.\n`
      : `Just prose, no frontmatter block.\n`,
  );
  return dir;
};

const memoryDirFor = (folder: string): string => {
  const real = realpathSync(folder);
  const hash = new Bun.CryptoHasher("sha256").update(real).digest("hex").slice(0, 8);
  return join(memoryRoot, `${basename(real)}-${hash}`, "repo");
};

const addNote = (memory: string, rel: string, description: string): void => {
  const path = join(memory, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `---\ndescription: ${description}\n---\n\nThe note body.\n`);
};

const build = (
  mode: HandoverMode,
  extra: Omit<Partial<HandoverInput>, "mode"> = {},
): Promise<Handed> =>
  buildHandover({
    mode,
    thread_dir: threadDir,
    cwd: workspace,
    home,
    skill_roots: [skillRoot],
    memory_root: memoryRoot,
    own_skill_names: OWN,
    ...extra,
  });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-handover-")));
  skillRoot = join(base, "skills");
  memoryRoot = join(base, "memory");
  workspace = join(base, "workspace");
  home = join(base, "home");
  mkdirSync(skillRoot);
  mkdirSync(workspace);
  mkdirSync(home);
  threadDir = join(base, "thread");
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

test("skill-dir mode writes the rule and one pointer skill per handed skill", async () => {
  const alpha = addSkill("alpha", "Does alpha things.");
  addSkill("beta", "Does beta things.");
  addSkill("omo-harness", "Starts harness children, so it must never be handed over.");
  addNote(memoryDirFor(workspace), "system/rules.md", "House rules.");

  const handed = await build("skill-dir", { parent: { thread: "parent-thread-7" } });

  expect(handed.handover_dir).toBe(join(threadDir, "handover"));
  expect("context" in handed).toBe(false);
  expect(handed.skills).toEqual([
    { name: "alpha", path: alpha },
    { name: "beta", path: join(skillRoot, "beta") },
  ]);
  const pointer = readFileSync(
    join(threadDir, "handover", ".agents", "skills", "alpha", "SKILL.md"),
    "utf8",
  );
  expect(pointer).toContain(join(alpha, "SKILL.md"));
  expect(existsSync(join(threadDir, "handover", ".agents", "skills", "omo-harness"))).toBe(false);
  const rule = readFileSync(join(threadDir, "handover", "AGENTS.md"), "utf8");
  expect(rule).toContain("parent-thread-7");
  expect(rule).toContain("House rules.");
  expect(rule).toContain(memoryRoot);
});

test("index mode returns the rule with a skill index and writes no handover folder", async () => {
  const alpha = addSkill("alpha", "Does alpha things. A second sentence never shown.");
  addSkill("beta", "Does beta things.");
  const memory = memoryDirFor(workspace);
  addNote(memory, "system/rules.md", "House rules.");

  const handed = await build("index", { parent: { thread: "parent-thread-9" } });

  const text = handed.context ?? "";
  expect("handover_dir" in handed).toBe(false);
  expect(existsSync(join(threadDir, "handover"))).toBe(false);
  expect(text).toContain("parent-thread-9");
  expect(text).toContain(join(memory, "system", "rules.md"));
  expect(text).toContain(memoryRoot);
  expect(text).toContain(`- alpha: Does alpha things. (${join(alpha, "SKILL.md")})`);
  expect(text).toContain(`- beta: Does beta things. (${join(skillRoot, "beta", "SKILL.md")})`);
  expect(text).not.toContain("A second sentence never shown");
});

test("native mode returns only the parent pointer and writes no folder", async () => {
  addSkill("alpha", "Does alpha things.");
  addNote(memoryDirFor(workspace), "system/rules.md", "House rules.");

  const handed = await build("native", {
    parent: { thread: "parent-thread-3", origin: "box-west" },
  });

  expect("handover_dir" in handed).toBe(false);
  expect(handed.skills).toEqual([]);
  expect(handed.memory_dirs).toEqual([]);
  expect(existsSync(threadDir)).toBe(false);
  expect(handed.context).toContain("parent-thread-3");
  expect(handed.context).toContain("box-west");
  expect(handed.context).toContain("coding-agent-sessions");
  expect(handed.context).not.toContain(memoryRoot);
  expect(handed.context).not.toContain("alpha");
  expect(handed.context).not.toContain("House rules.");
});

test("native mode without a parent returns no context", async () => {
  const handed = await build("native");

  expect("context" in handed).toBe(false);
});

test("the index stays under 20,000 bytes with 200 skills", async () => {
  const long = (i: number) =>
    `Skill ${i} covers one narrow part of the system and carries a long first sentence so every index line is long enough to overflow the byte budget.`;
  for (let i = 0; i < 200; i++) addSkill(`skill-${String(i).padStart(3, "0")}`, long(i));

  const handed = await build("index");
  const text = handed.context ?? "";

  expect(Buffer.byteLength(text)).toBeLessThan(20_000);
  expect(text).toContain(memoryRoot);
  expect(text).toContain("- skill-000:");
  expect(text).not.toContain("- skill-199:");
  expect(text).toMatch(/\d{1,3} handed skills are left out of this index/);
});

test("include narrows the handover to the named skills", async () => {
  addSkill("alpha", "Does alpha things.");
  addSkill("beta", "Does beta things.");

  const handed = await build("index", { handover: { include: ["beta"] } });

  expect(handed.skills).toEqual([{ name: "beta", path: join(skillRoot, "beta") }]);
  expect(handed.context).toContain("- beta:");
  expect(handed.context).not.toContain("- alpha:");
});

test("including a skill no root holds is refused", async () => {
  addSkill("alpha", "Does alpha things.");

  const caught = await build("skill-dir", { handover: { include: ["missing"] } }).catch(
    (error: unknown) => error,
  );

  expect(caught).toBeInstanceOf(Refusal);
  expect(caught instanceof Refusal ? caught.body.code : undefined).toBe("invalid_arguments");
  expect(existsSync(threadDir)).toBe(false);
});

test("a skill folder whose SKILL.md has no frontmatter is skipped with the reason", async () => {
  addSkill("alpha", "Does alpha things.");
  const blank = addSkill("blank", "", false);

  const handed = await build("index");

  expect(handed.skipped).toEqual([{ path: blank, reason: "no frontmatter" }]);
  expect(handed.skills.map((skill) => skill.name)).toEqual(["alpha"]);
  expect(handed.context).not.toContain("blank");
});

test("memory of the working folder and the home is indexed and other folders are left out", async () => {
  const workspaceMemory = memoryDirFor(workspace);
  const homeMemory = memoryDirFor(home);
  addNote(workspaceMemory, "system/rules.md", "House rules.");
  addNote(homeMemory, "reference/facts.md", "A durable fact.");
  const elsewhere = join(base, "elsewhere");
  mkdirSync(elsewhere);
  addNote(memoryDirFor(elsewhere), "system/other.md", "Other rules.");

  const handed = await build("index");

  expect(handed.memory_dirs.slice().sort()).toEqual([homeMemory, workspaceMemory].sort());
  expect(handed.context).toContain("House rules.");
  expect(handed.context).toContain("A durable fact.");
  expect(handed.context).not.toContain("Other rules.");
});

test("with no memory folder the rule still names where every project's memory lives", async () => {
  const handed = await build("index");

  expect(handed.memory_dirs).toEqual([]);
  expect(handed.context).toContain(memoryRoot);
});

test("a cwd that is no folder on this machine looks up only the home's memory", async () => {
  const homeMemory = memoryDirFor(home);
  addNote(homeMemory, "reference/facts.md", "A durable fact.");

  const handed = await build("index", { cwd: join(base, "on-another-machine") });

  expect(handed.memory_dirs).toEqual([homeMemory]);
});

test("handover none hands no skill over but still writes the rule", async () => {
  addSkill("alpha", "Does alpha things.");

  const handed = await build("skill-dir", { handover: "none" });

  expect(handed.skills).toEqual([]);
  expect(handed.skipped).toEqual([]);
  expect(existsSync(join(threadDir, "handover", "AGENTS.md"))).toBe(true);
  expect(existsSync(join(threadDir, "handover", ".agents"))).toBe(false);
});

test("the memory cut notice fits in AGENTS.md without splitting a UTF-8 line", async () => {
  const notes = Array.from({ length: 80 }, (_, i) => ({
    path: `/memory/system/${i}.md`,
    description: "한".repeat(68),
  }));
  const context = {
    memory_root: "/memory",
    memory: [{ dir: "/memory", standing: notes, notes: [], topics: [] }],
  };
  const pad = { path: "/memory/system/pad.md", description: "끝" };
  notes.push(pad);
  pad.description += "x".repeat(19999 - Buffer.byteLength(renderContext(context, 30000)));
  const fitting = renderContext(context);
  expect(Buffer.byteLength(fitting)).toBe(19999);
  expect(fitting).toContain(pad.description);
  notes.push({ path: "/memory/system/overflow.md", description: "한".repeat(68) });
  await writeContext(threadDir, context);
  const text = readFileSync(join(threadDir, "AGENTS.md"), "utf8");
  expect(text).toContain("The index is cut here.");
  expect(Buffer.byteLength(text)).toBeLessThan(20000);
  expect(text).not.toContain(pad.path);
  expect(text).toContain(notes[0]?.description ?? "missing note");
});

test("the skill notice and both surrounding newlines count toward the index cap", () => {
  const context = { memory_root: "/memory", memory: [] };
  const first = { name: "alpha", path: "/skills/alpha", description: "한" };
  const last = { name: "beta", path: "/skills/beta", description: "x".repeat(20000) };
  const render = () => renderIndex(context, [first, last]);
  first.description += "x".repeat(19999 - Buffer.byteLength(render()));
  const fitting = render();
  expect(Buffer.byteLength(fitting)).toBe(19999);
  expect(fitting).toContain("1 handed skills");
  first.description += "x";
  const cut = render();
  expect(Buffer.byteLength(cut)).toBeLessThan(20000);
  expect(cut).not.toContain("- alpha:");
  expect(cut).toContain("2 handed skills");
});
