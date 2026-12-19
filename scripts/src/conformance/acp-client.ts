import { isRecord } from "../core/disk/files.ts";
import { acpBench, calls, onV2, paramsOf, resumable } from "./acp-kit.ts";
import { expectOk, judge, probe, required, startThread, type Check } from "./clause.ts";

// What the host declares for the client that created a thread (thread_create({ client })): the
// unstable display markers it asked for, its `_meta` at the same paths, and nothing it did not ask.

export const clientPart: Check = async (kit) => {
  const bench = acpBench(kit, "client", { caps: resumable(kit) });
  const rootMeta = { "example.com/client": 2 };
  const sessionMeta = { "example.com/session": 1 };
  // An unstable marker of each version: v1's session.cursors, v2's session.commands.
  const marker = onV2(kit) ? "commands" : "cursors";
  const asked = {
    session: { [marker]: {}, _meta: sessionMeta },
    // What the host serves, and a field it never serves: asking for them declares nothing.
    fs: { readTextFile: true, writeTextFile: true, exampleOnly: true },
    terminal: true,
    madeUp: {},
    _meta: rootMeta,
  };
  const created = expectOk(
    await bench.client.thread_create({
      ...bench.create,
      harness: kit.driver.id,
      client: { name: "an editor", version: "1.0.0", capabilities: asked },
      prompt: probe("client"),
    }),
    "create with a client",
  );
  required(await bench.result(created.thread.thread, "t0001"), "the turn");
  const plain = await startThread(kit, bench, { prompt: probe("plain") });
  required(await bench.result(plain, "t0001"), "the plain turn");
  // The probe and each runner send initialize; only the created thread's runner knows its client.
  const declared = calls(bench.facts(), "initialize").map(
    (frame) => paramsOf(frame)[onV2(kit) ? "capabilities" : "clientCapabilities"],
  );
  const asking = declared.filter(
    (each) => isRecord(each) && isRecord(each["session"]) && isRecord(each["session"][marker]),
  );
  const withClient = asking[0];
  // The served fields of a thread made without a client, on the same preset and runner kind.
  // The probe's initialize serves nothing; the plain thread's runner, started last, does.
  const plainOne = declared.filter((each) => isRecord(each) && !asking.includes(each)).at(-1);
  const servedOf = (value: unknown): string => {
    if (!isRecord(value)) return "none";
    const strip = (inner: unknown): unknown =>
      isRecord(inner)
        ? Object.fromEntries(
            Object.entries(inner).flatMap(([name, item]) =>
              name === "_meta" ? [] : [[name, strip(item)]],
            ),
          )
        : inner;
    return JSON.stringify(
      ["fs", "terminal", "auth", "elicitation", "madeUp"].map((name) => strip(value[name]) ?? null),
    );
  };
  const session = isRecord(withClient) ? withClient["session"] : undefined;
  return judge(
    [
      [isRecord(session) && isRecord(session[marker]), `the asked ${marker} were not declared`],
      [
        isRecord(withClient) && JSON.stringify(withClient["_meta"]) === JSON.stringify(rootMeta),
        "the client's _meta was not declared at the root",
      ],
      [
        isRecord(session) && JSON.stringify(session["_meta"]) === JSON.stringify(sessionMeta),
        "the client's session _meta was not declared at its path",
      ],
      [
        // What the host serves depends on the thread's preset alone, never on a client's ask.
        servedOf(withClient) === servedOf(plainOne),
        `a client's ask changed what the host serves: ${servedOf(withClient)} vs ${servedOf(plainOne)}`,
      ],
      [
        asking.length === 1 && declared.length >= 2,
        `${marker} were declared in ${asking.length} of ${declared.length} initializes`,
      ],
    ],
    "a creating client's display markers and _meta are declared, and only for its thread",
  );
};
