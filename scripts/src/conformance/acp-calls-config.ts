import { acpBench, calls, onV2, paramsOf, resumable } from "./acp-kit.ts";
import { expectOk, judge, probe, required, startThread, type Check } from "./clause.ts";

// A14 and the fork part of A04: the session's options, models, title and copies.

// Config options: read from the session's report, set and applied from the next turn, refused
// for a value the option does not take.
export const config: Check = async (kit) => {
  const options = [
    {
      id: "effort",
      name: "Effort",
      type: "select",
      currentValue: "low",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
  ];
  const bench = acpBench(kit, "config", { caps: resumable(kit), config_options: options });
  const thread = await startThread(kit, bench, { prompt: probe("config") });
  required(await bench.result(thread, "t0001"), "the first turn");
  await bench.idle(thread);
  const read = await bench.client.thread_config_get({ thread });
  const wrong = await bench.client.thread_config_set({ thread, config_id: "effort", value: "max" });
  expectOk(
    await bench.client.thread_config_set({ thread, config_id: "effort", value: "high" }),
    "set",
  );
  expectOk(
    await bench.client.thread_send({ thread, message: probe("config two"), delivery: "follow_up" }),
    "send",
  );
  required(await bench.result(thread, "t0002"), "the second turn");
  const set = calls(bench.facts(), "session/set_config_option").map(paramsOf);
  return judge(
    [
      [
        read.kind === "ok" && read.options.length === 1,
        "thread_config_get did not read the agent's options",
      ],
      [wrong.kind === "error", "a value the option does not take was stored"],
      [
        set.some((each) => each["configId"] === "effort" && each["value"] === "high"),
        "the value set did not reach the agent",
      ],
    ],
    "an agent's options read, set and applied from the next turn",
  );
};

const SESSIONS = { resume: {}, close: {} };

// The unstable session rows of Appendix B a shipping agent offers: a fork copies the source
// thread's session through `session/fork`, and the copy runs resumed from it.
export const forkPart: Check = async (kit) => {
  const offered = acpBench(kit, "fork", {
    caps: onV2(kit)
      ? { session: { fork: {} } }
      : { loadSession: true, sessionCapabilities: { ...SESSIONS, fork: {} } },
  });
  const source = await startThread(kit, offered, { prompt: probe("source") });
  required(await offered.result(source, "t0001"), "the source turn");
  await offered.idle(source);
  const sourceSession = paramsOf(calls(offered.facts(), "session/prompt")[0])["sessionId"];
  const forked = expectOk(
    await offered.client.thread_create({
      ...offered.create,
      harness: kit.driver.id,
      fork_from: source,
      prompt: probe("copy"),
    }),
    "fork",
  ).thread.thread;
  required(await offered.result(forked, "t0001"), "the copy's turn");
  const fork = calls(offered.facts(), "session/fork");
  const resumed = paramsOf(calls(offered.facts(), "session/resume").at(-1))["sessionId"];
  const bare = acpBench(kit, "no-fork", { caps: resumable(kit) });
  const plain = await startThread(kit, bare, { prompt: probe("plain") });
  required(await bare.result(plain, "t0001"), "the plain turn");
  const refused = await bare.client.thread_create({
    ...bare.create,
    harness: kit.driver.id,
    fork_from: plain,
  });
  return judge(
    [
      [
        fork.length === 1 && paramsOf(fork[0])["sessionId"] === sourceSession,
        `session/fork was sent ${JSON.stringify(fork)}`,
      ],
      [
        typeof resumed === "string" && resumed !== sourceSession,
        `the copy resumed ${String(resumed)}, not a session of its own`,
      ],
      [
        refused.kind === "error" && refused.error.code === "unsupported",
        "a fork of an agent without session/fork was not refused",
      ],
    ],
    "fork_from goes through session/fork when the agent offers it",
  );
};

// `models` lists the values of the agent's model option through `session/options`, with no
// session opened, and thread_create's name and each thread_rename tell the agent the name through
// `session/set_title`.
export const optionsPart: Check = async (kit) => {
  const bench = acpBench(kit, "options", {
    caps: onV2(kit)
      ? { session: { options: {}, title: {} } }
      : { loadSession: true, sessionCapabilities: { ...SESSIONS, options: {}, title: {} } },
  });
  const listed = expectOk(
    await bench.client.models({ harness: kit.driver.id, refresh: true }),
    "models",
  );
  const opened = calls(bench.facts(), "session/new").length;
  const thread = await startThread(kit, bench, { prompt: probe("title"), name: "named" });
  required(await bench.result(thread, "t0001"), "the first turn");
  await bench.idle(thread);
  expectOk(await bench.client.thread_rename({ thread, name: "renamed" }), "rename");
  expectOk(
    await bench.client.thread_send({ thread, message: probe("again"), delivery: "follow_up" }),
    "send",
  );
  required(await bench.result(thread, "t0002"), "the second turn");
  await bench.idle(thread);
  expectOk(
    await bench.client.thread_send({ thread, message: probe("third"), delivery: "follow_up" }),
    "send",
  );
  required(await bench.result(thread, "t0003"), "the third turn");
  // A rename away and back again tells the agent each newest name.
  for (const [name, turn] of [
    ["other", "t0004"],
    ["renamed", "t0005"],
  ] as const) {
    await bench.idle(thread);
    expectOk(await bench.client.thread_rename({ thread, name }), "rename");
    expectOk(
      await bench.client.thread_send({ thread, message: probe(turn), delivery: "follow_up" }),
      "send",
    );
    required(await bench.result(thread, turn), `turn ${turn}`);
  }
  const titles = calls(bench.facts(), "session/set_title").map((frame) => paramsOf(frame)["title"]);
  return judge(
    [
      [
        JSON.stringify(listed.models.map((model) => model.id)) ===
          JSON.stringify(["default", "m-a", "m-b"]),
        `models listed ${JSON.stringify(listed.models)}`,
      ],
      [calls(bench.facts(), "session/options").length >= 1, "session/options was not asked"],
      [opened === 0, "listing the models opened a session"],
      [
        JSON.stringify(titles) === JSON.stringify(["named", "renamed", "other", "renamed"]),
        `the agent was titled ${JSON.stringify(titles)}: the created name and each rename once, a rename back included`,
      ],
    ],
    "models come from session/options and a rename reaches the agent as its title",
  );
};
