import { isRecord, type Json } from "../core/disk/files.ts";
import type { Preset } from "../driver-kit/capabilities.ts";
import { ACP_CAPABILITIES } from "../wire/acp/capabilities.ts";
import {
  acpBench,
  calls,
  onV2,
  paramsOf,
  prompting,
  resumable,
  surfaceOf,
  surfaceRow,
  versionOf,
} from "./acp-kit.ts";
import { expectOk, judge, probe, required, startThread, type Check } from "./clause.ts";

// A02-DECLARED and A03-GATED: what the host declares to the agent, and what the agent's own
// capabilities decide of the surface the host offers, on the version the surface pins.

// Under each preset the surface offers, initialize declares the display capabilities and exactly
// what the peer serves under that preset (on v1 a write where a file change is allowed, a terminal
// where a command is; v2 has neither).
// Written out, not computed by the code under test: v1's display markers, then what is served.
const DISPLAY_V1 = {
  plan: {},
  session: { compaction: {}, configOptions: { boolean: {} }, notices: {} },
  subagents: {},
};
const ASKING = { elicitation: { form: {}, url: {} } };
// v2 has no client file or terminal methods: every preset declares the same.
const V2_DECLARED = { ...ASKING, auth: { terminal: {} } };
const DECLARED: Readonly<Record<"v1" | "v2", Readonly<Record<Preset, Json>>>> = {
  v1: {
    "full-access": {
      ...DISPLAY_V1,
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
      ...ASKING,
      auth: { terminal: true },
    },
    "accept-edits": {
      ...DISPLAY_V1,
      fs: { readTextFile: true, writeTextFile: true },
      ...ASKING,
      auth: { terminal: true },
    },
    auto: { ...DISPLAY_V1, fs: { readTextFile: true }, ...ASKING, auth: { terminal: true } },
    "read-only": { ...DISPLAY_V1, fs: { readTextFile: true }, ...ASKING, auth: { terminal: true } },
  },
  v2: {
    "full-access": V2_DECLARED,
    "accept-edits": V2_DECLARED,
    auto: V2_DECLARED,
    "read-only": V2_DECLARED,
  },
};

export const declared: Check = async (kit) => {
  const version = versionOf(kit);
  const presets = (kit.surface ?? kit.driver).capabilities.presets;
  const seen = await Promise.all(
    presets.map(async (preset) => {
      const bench = acpBench(kit, `declared-${preset}`, { caps: resumable(kit) });
      const thread = await startThread(kit, bench, {
        prompt: probe("declared"),
        permission_preset: preset,
      });
      required(await bench.result(thread, "t0001"), `the turn under ${preset}`);
      const sent = paramsOf(calls(bench.facts(), "initialize").at(-1));
      const capabilities = sent[version === "v2" ? "capabilities" : "clientCapabilities"];
      const expected = DECLARED[version][preset];
      return [
        JSON.stringify(capabilities) === JSON.stringify(expected),
        `under ${preset} declared ${JSON.stringify(capabilities)}`,
      ] as const;
    }),
  );
  return judge(
    seen,
    `under ${presets.join(", ")} the host declares the display capabilities and what it serves there`,
  );
};

// A capabilities object holding only `path`: v1's `loadSession` is a boolean, the rest objects.
const nested = (path: string): Json => {
  const [head = "", ...rest] = path.split(".");
  if (rest.length === 0) return { [head]: head === "loadSession" ? true : {} };
  return { [head]: nested(rest.join(".")) };
};

const EVERY_BLOCK = {
  v1: { image: true, audio: true, embeddedContext: true },
  v2: { image: {}, audio: {}, embeddedContext: {}, skill: {} },
};
// A block of a type no surface names needs no grant on v2, whose content union is open.
const UNGATED = { v1: [], v2: ["other"] };
// Every session-open field an agent can advertise, in each version's place, and what the surface
// then offers: its MCP transports, its system prompt modes, and add_dirs.
const EVERY_OPENING = {
  v1: {
    mcpCapabilities: { http: true, sse: true },
    sessionCapabilities: { additionalDirectories: {}, systemPrompt: { mode: { override: {} } } },
  },
  v2: {
    session: {
      mcp: { stdio: {}, http: {} },
      additionalDirectories: {},
      systemPrompt: { mode: { override: {} } },
    },
  },
};
const EVERY_TRANSPORT = { v1: ["stdio", "http", "sse"], v2: ["stdio", "http"] };
const BARE_TRANSPORT = { v1: ["stdio"], v2: [] };

const EVERY_TYPE = {
  v1: ["image", "audio", "resource"],
  v2: ["image", "audio", "resource", "skill", "other"],
};

export const gated: Check = async (kit) => {
  const surface = surfaceOf(kit);
  const version = versionOf(kit);
  const bare = acpBench(kit, "bare", { caps: {} });
  const none = await surfaceRow(bare, kit.driver.id, surface);
  const probedOnly = calls(bare.facts(), "session/new").length === 0;
  const full = acpBench(kit, "full", { caps: prompting(kit, EVERY_BLOCK[version]) });
  const all = await surfaceRow(full, kit.driver.id, surface);
  const opening = acpBench(kit, "opening", { caps: EVERY_OPENING[version] });
  const opens = (await surfaceRow(opening, kit.driver.id, surface))?.capabilities;
  // Every field the map reads decides its name in the row: present alone, it grants that name.
  const walked: string[] = [];
  for (const [path, name] of Object.entries(ACP_CAPABILITIES[version].agent)) {
    const one = acpBench(kit, `field-${walked.length}`, { caps: nested(path) });
    const granted = (await surfaceRow(one, kit.driver.id, surface))?.acp?.["granted"];
    if (!isRecord(granted) || granted[name] !== true) walked.push(`${path} -> ${name}`);
  }
  const bareGranted = none?.acp?.["granted"];
  const thread = await startThread(kit, bare, { prompt: probe("gated") });
  required(await bare.result(thread, "t0001"), "the turn");
  expectOk(await bare.client.thread_close({ thread }), "close");
  return judge(
    [
      [none !== undefined && all !== undefined, "harnesses() lists no surface " + surface],
      [
        none?.capabilities.resume === onV2(kit),
        "resume is offered as the agent advertises it on v1, and always on v2",
      ],
      [
        JSON.stringify(none?.capabilities.content ?? []) === JSON.stringify(UNGATED[version]),
        `an agent without prompt capabilities takes ${JSON.stringify(none?.capabilities.content)}`,
      ],
      [
        isRecord(none?.acp) && isRecord(none.acp["initialize"]),
        "the surface row keeps no initialize answer",
      ],
      [probedOnly, "the probe opened a session"],
      [walked.length === 0, `fields that did not grant their name: ${walked.join(", ")}`],
      [
        isRecord(bareGranted) && Object.values(bareGranted).every((value) => value === false),
        "an agent that advertises nothing is granted something",
      ],
      [all?.capabilities.resume === true, "an agent with resume does not offer it"],
      [
        JSON.stringify(all?.capabilities.content) === JSON.stringify(EVERY_TYPE[version]),
        `an agent with every prompt capability takes ${JSON.stringify(all?.capabilities.content)}`,
      ],
      [
        JSON.stringify(none?.capabilities.mcp) === JSON.stringify(BARE_TRANSPORT[version]) &&
          JSON.stringify(none?.capabilities.system_prompt) === "[]" &&
          none?.capabilities.add_dirs === false,
        `an agent that advertises nothing offers mcp ${JSON.stringify(none?.capabilities.mcp)}, system_prompt ${JSON.stringify(none?.capabilities.system_prompt)}, add_dirs ${String(none?.capabilities.add_dirs)}`,
      ],
      [
        JSON.stringify(opens?.mcp) === JSON.stringify(EVERY_TRANSPORT[version]) &&
          JSON.stringify(opens?.system_prompt) === '["append","override"]' &&
          opens?.add_dirs === undefined,
        `an agent that advertises every session-open field offers mcp ${JSON.stringify(opens?.mcp)}, system_prompt ${JSON.stringify(opens?.system_prompt)}, add_dirs ${String(opens?.add_dirs)}`,
      ],
      [
        calls(bare.facts(), "session/close").length === (onV2(kit) ? 1 : 0),
        "session/close is sent on v1 only when advertised, and always on v2",
      ],
    ],
    "what the agent advertises decides the surface's capabilities; nothing it lacks is sent",
  );
};
