import { expect, test } from "bun:test";
import type { Json } from "../src/core/disk/files.ts";
import type { ThreadContext } from "../src/driver-kit/contract.ts";
import type { PresetMap } from "../src/driver-kit/fap-spec.ts";
import { StartRefused, type Ask, type Frame } from "../src/driver-kit/specs.ts";
import { readInitialize } from "../src/wire/acp/negotiate.ts";
import type { AcpVersion } from "../src/wire/acp/capabilities.ts";
import { acpDriver } from "../src/driver-kit/acp.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { acpEngine, ioWith, methods, THREAD, turn } from "./support/acp-engine.ts";
import { scriptedChild } from "./support/scripted-rpc.ts";
import { openSession } from "../src/wire/acp/session.ts";

// A preset's mode and config values are checked against what the agent lists before any is sent:
// one the agent does not offer ends the start `mode_not_found`, naming the preset, the value and
// what the agent offers; an agent that lists none is sent the value as written (code-yeongyu/fap-drivers#7).

const thread: ThreadContext = {
  thread: "t",
  binary: "agent",
  cwd: "/work",
  model: "default",
  preset: "full-access",
  add_dirs: [],
  extra_args: [],
  env: {},
  hide: [],
};

const MODES = { currentModeId: "default", availableModes: [{ id: "default" }, { id: "plan" }] };
const MODE_OPTION = {
  id: "mode",
  category: "mode",
  type: "select",
  currentValue: "read-only",
  options: [{ value: "read-only" }, { value: "auto" }, { value: "agent-full-access" }],
};

const opened = async (answer: Json, map: PresetMap, version: AcpVersion = "v1") => {
  const sent: Frame[] = [];
  const ask: Ask = (make) => {
    const { send } = make(`h${sent.length}`);
    sent.push(send);
    const result = send["method"] === "session/new" ? { sessionId: "s1", ...answer } : {};
    return Promise.resolve({ jsonrpc: "2.0", id: send["id"], result });
  };
  const initialized = readInitialize({
    protocolVersion: version === "v2" ? 2 : 1,
    agentCapabilities: {},
  });
  const result = await openSession(ask, thread, initialized, map, version).then(
    () => "opened",
    (error: unknown) => error,
  );
  const configured = sent.slice(1).map((frame) => frame["method"]);
  return { result, configured };
};

test("a mode the agent does not list ends the start, naming the preset, the value and its modes", async () => {
  const { result, configured } = await opened({ modes: MODES }, { mode: "agent-full-access" });

  expect(result).toBeInstanceOf(StartRefused);
  expect(result).toMatchObject({ kind: "mode_not_found" });
  expect((result instanceof StartRefused && result.next_action) || "").toContain(
    "permission_preset",
  );
  for (const word of ["full-access", "agent-full-access", "default", "plan"])
    expect(String(result)).toContain(word);
  expect(configured).toEqual([]);
});

test("a mode the agent lists is set", async () => {
  const { result, configured } = await opened({ modes: MODES }, { mode: "plan" });

  expect(result).toBe("opened");
  expect(configured).toEqual(["session/set_mode"]);
});

for (const version of ["v1", "v2"] as const)
  test(`a config value its option does not list ends the start (${version})`, async () => {
    const { result, configured } = await opened(
      { configOptions: [MODE_OPTION] },
      { config: { mode: "full-access" } },
      version,
    );

    expect(result).toMatchObject({ kind: "mode_not_found" });
    expect(String(result)).toContain("agent-full-access");
    expect(configured).toEqual([]);
  });

test("a config option the agent's list does not have ends the start", async () => {
  const { result } = await opened(
    { configOptions: [MODE_OPTION] },
    { config: { approval: "never" } },
  );

  expect(result).toMatchObject({ kind: "mode_not_found" });
});

test("an agent that lists no modes and no options is sent the preset as written", async () => {
  const { result, configured } = await opened({}, { mode: "anything", config: { mode: "x" } });

  expect(result).toBe("opened");
  expect(configured).toEqual(["session/set_config_option", "session/set_mode"]);
});

test("through the ACP driver: the agent lists default and plan, the preset maps agent-full-access", async () => {
  const child = scriptedChild(acpEngine({ turn: () => ({ stopReason: "end_turn" }) }));
  const spec = {
    fap: 1,
    id: "renamed",
    label: "renamed",
    wire: "acp",
    command: ["agent", "acp"],
    acp: { versions: [1], presets: { "full-access": { mode: "agent-full-access" } } },
  } as const;

  const outcome = await acpDriver(spec, kit)
    .open({ ...THREAD, preset: "full-access" })
    .run(turn("go"), ioWith(child, []));

  expect(outcome).toMatchObject({ status: "error", error_kind: "mode_not_found" });
  for (const word of ["full-access", "agent-full-access", "default", "plan"])
    expect(JSON.stringify(outcome)).toContain(word);
  expect(methods(child)).not.toContain("session/set_mode");
  expect(methods(child)).not.toContain("session/prompt");
});
