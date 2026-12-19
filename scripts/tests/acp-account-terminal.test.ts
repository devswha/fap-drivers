import { expect, test } from "bun:test";
import type { Json } from "../src/core/disk/files.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { login, type Short } from "../src/wire/acp/account.ts";

// A sign-in method of type `terminal` is answered as the exact command a person runs, with every
// environment name that decides which program runs or what it loads flagged, and nothing run. A
// method whose command cannot be said exactly is refused.

const agentWith = (method: Json): Short => ({
  initialized: {
    protocol_version: 1,
    agent_capabilities: {},
    auth_methods: [{ id: "tui", type: "terminal", ...method }],
    steering: false,
    raw: {},
  },
  call: () => Promise.reject(new Error("a terminal method sends nothing")),
});

const LOADERS = {
  BASH_ENV: "/x",
  ENV: "/x",
  PERL5OPT: "-Mx",
  RUBYOPT: "-rx",
  JAVA_TOOL_OPTIONS: "-javaagent:x",
  PYTHONSTARTUP: "/x",
  GIT_SSH_COMMAND: "x",
  HOME: "/x",
  NODE_OPTIONS: "--x",
  LD_PRELOAD: "/x",
  PATH: "/x",
};

test("every name that loads code or picks the program is flagged, and a plain one is not", async () => {
  const answer = await login(agentWith({ env: { ...LOADERS, MODE: "a" } }), "v1", "/bin/a", "tui");
  expect(answer).toMatchObject({ method_type: "terminal", argv: ["/bin/a"] });
  const flagged = "flagged" in answer ? [...(answer.flagged ?? [])].toSorted() : [];
  expect(flagged).toEqual(Object.keys(LOADERS).toSorted());
});

const refusalOf = async (method: Json) => {
  try {
    await login(agentWith(method), "v1", "/bin/a", "tui");
  } catch (error) {
    if (error instanceof Refusal) return error.body;
    throw error;
  }
  throw new Error("not refused");
};

test("a method whose arguments or environment hold a value that is not a string is refused", async () => {
  for (const method of [
    { args: ["--login", 7, "--profile"] },
    { args: "--login" },
    { env: { MODE: 1 } },
    { env: ["MODE=a"] },
  ]) {
    expect(await refusalOf(method)).toMatchObject({
      code: "unsupported",
      details: { reason: "terminal_method_malformed", method_id: "tui" },
    });
  }
});
