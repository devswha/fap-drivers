import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isRecord, type Json } from "../core/disk/files.ts";
import { acpBench, calls, onV2, paramsOf, RESUMABLE_V1 } from "./acp-kit.ts";
import { expectOk, judge, probe, required, startThread, type Check } from "./clause.ts";

// A12-MCP: each MCP transport against its capability, the servers sent again when the next runner
// resumes the session, and their secrets masked. A transport the agent did not advertise is
// refused at thread_create; one it did reaches session/new and, re-handed by a send, the resume
// of the next runner; and the secrets, which the stand-in repeats back in its text, are in no
// file of the thread and in no answer.

const fileTexts = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? fileTexts(path) : [readFileSync(path, "latin1")];
  });

const serversOf = (frame: Json | undefined): unknown => paramsOf(frame)["mcpServers"];

export const mcp: Check = async (kit) => {
  const v2 = onV2(kit);
  const secret = `conformance-secret-${crypto.randomUUID()}`;
  const stdio = {
    name: "files",
    command: "/usr/bin/true",
    env: [{ name: "TOKEN", value: secret }],
  };
  const http = {
    type: "http" as const,
    name: "web",
    url: "https://mcp.invalid/",
    headers: [{ name: "Authorization", value: secret }],
  };
  // Without http the http server is refused at create, before anything is sent.
  const bare = acpBench(kit, "mcp-bare", {
    caps: v2 ? { session: { mcp: { stdio: {} } } } : RESUMABLE_V1,
  });
  await bare.serving;
  const refused = await bare.client.thread_create({
    ...bare.create,
    harness: kit.driver.id,
    mcp_servers: [http],
  });
  const bench = acpBench(kit, "mcp", {
    caps: v2
      ? { session: { mcp: { stdio: {}, http: {} } } }
      : { ...RESUMABLE_V1, mcpCapabilities: { http: true } },
    updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: secret } }],
  });
  const thread = await startThread(kit, bench, {
    prompt: probe("mcp"),
    mcp_servers: [stdio, http],
  });
  const first = required(await bench.result(thread, "t0001"), "the first turn");
  await bench.idle(thread);
  const bareSend = await bench.client.thread_send({ thread, message: probe("bare") });
  expectOk(
    await bench.client.thread_send({
      thread,
      message: probe("two"),
      mcp_values: [
        { server: "files", name: "TOKEN", value: secret },
        { server: "web", name: "Authorization", value: secret },
      ],
    }),
    "the send that re-hands the values",
  );
  const second = required(await bench.result(thread, "t0002"), "the second turn");
  await bench.idle(thread);
  const facts = bench.facts();
  const opened = serversOf(calls(facts, "session/new").at(0));
  const resumed = serversOf(
    calls(facts, "session/resume").at(-1) ?? calls(facts, "session/load").at(-1),
  );
  const named = (value: unknown) =>
    Array.isArray(value) ? value.map((each) => (isRecord(each) ? each["name"] : undefined)) : [];
  const answers = JSON.stringify([first, second]);
  return judge(
    [
      [
        refused.kind === "error" && refused.error.code === "unsupported",
        "an http server was taken by an agent that does not advertise http",
      ],
      [first.status === "success", `the first turn ended ${first.status}`],
      [
        JSON.stringify(named(opened)) === '["files","web"]',
        "session/new did not carry both servers",
      ],
      [
        bareSend.kind === "error" && bareSend.error.details?.["reason"] === "env_not_applied",
        "a send without the values was not refused env_not_applied",
      ],
      [second.status === "success", `the second turn ended ${second.status}`],
      [
        JSON.stringify(named(resumed)) === '["files","web"]',
        "the resume did not carry both servers",
      ],
      [!answers.includes(secret), "a turn's answer holds a server secret"],
      [
        !fileTexts(bench.dir(thread)).some((text) => text.includes(secret)),
        "a file of the thread holds a server secret",
      ],
    ],
    "each transport against its capability; the servers sent again on resume; their secrets masked",
  );
};
