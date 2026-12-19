import { expect, test } from "bun:test";
import { join } from "node:path";
import type { Settings } from "../../../src/core/env-secrets/env.ts";
import { isRecord, type Json } from "../../../src/core/disk/files.ts";
import { Refusal, type Result } from "../../../src/core/primitives/result.ts";
import { LOCAL } from "../../../src/device/reach.ts";
import { decode } from "../../../src/link/exec.ts";
import { linkTo, type Link } from "../../../src/link/link.ts";
import { WAIT_MS } from "../client.ts";
import { ROUTES, type Kit, type Route } from "./kit.ts";

// L22: one scripted sequence of calls gives the same answers on every route it runs on. The local
// route, the reference, answers as the host itself does; what a caller on another machine reads
// of such an answer is that answer through the per-call route's decoding (exec.ts), which both
// remote routes share. Threads are named as a person names them (the bare selection), the way the
// local route looks them up. Ids, times, durations, the processes that made a thread and the
// folders of each run differ by nature and are named by token.

type Call = (op: string, params: Json) => Promise<Result<Json>>;

const MISSING = "0f4c9a52-8d3b-4e7a-9c1d-2b6e8f0a1c3d";
const ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
const TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;

const script = async (call: Call): Promise<Result<Json>[]> => {
  const created = await call("thread_create", { harness: "echo", name: "kit", prompt: "hello" });
  const view = created.kind === "ok" ? created["thread"] : undefined;
  const thread = isRecord(view) ? view["thread"] : undefined;
  if (typeof thread !== "string") throw new Error(`no thread created: ${JSON.stringify(created)}`);
  return [
    created,
    await call("thread_read", { thread, wait_ms: WAIT_MS }),
    await call("thread_send", { thread, message: "again" }),
    await call("thread_read", { thread, wait_ms: WAIT_MS }),
    await call("thread_rename", { thread, name: "kit-two" }),
    await call("thread_list", { all_scope: true }),
    await call("thread_read", { thread: MISSING }),
    await call("thread_close", { thread }),
  ];
};

// What a caller on another machine reads of an answer this host gave.
const asDevice = (settings: Settings, result: Result<Json>): Result<Json> => {
  try {
    return { ...decode(settings, "peer", JSON.stringify(result)), kind: "ok" };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return { kind: "error", error: error.body };
  }
};

const normalizer = (base: string) => {
  const ids = new Map<string, string>();
  const folder = new RegExp(`${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^'"\\s]*`, "g");
  const token = (id: string): string => {
    if (id === MISSING) return id;
    if (!ids.has(id)) ids.set(id, `<id-${ids.size}>`);
    return ids.get(id) ?? id;
  };
  const text = (value: string): string =>
    value
      .replace(folder, "<folder>")
      .replace(TIME, "<time>")
      .replace(ID, token)
      .replace(/process:\d+@/g, "process:<pid>@");
  const normalize = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(normalize);
    if (!isRecord(value)) return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "link")
        .map(([key, item]) => [
          key,
          typeof item === "number" && /_ms$|_seconds$|^cost_usd$|^p?pid$/.test(key)
            ? 0
            : normalize(item),
        ]),
    );
  };
  return normalize;
};

export const parityClauses = (kit: () => Kit, routes: readonly Route[] = ROUTES) => {
  test(`L22 [${routes.join(", ")}] one scripted sequence of calls answers the same on each route once details.link is dropped`, async () => {
    const { rig, reach, piped } = kit();
    const caller = reach.client();
    const piping = reach.client({ FAP_DRIVERS_STATE: join(rig.base, "state-pipe") });
    const linkOf: Readonly<Record<Route, () => readonly [Link, Settings]>> = {
      local: () => [linkTo(caller.settings, LOCAL), caller.settings],
      exec: () => [linkTo(caller.settings, "peer"), caller.settings],
      pipe: () => [piped({ client: piping, device: "peer" }).link, piping.settings],
    };
    const seen: Partial<Record<Route, unknown>> = {};
    for (const route of routes) {
      const [link, settings] = linkOf[route]();
      const call: Call = async (op, params) => {
        const result = await link.call(op, params);
        return route === "local" ? asDevice(settings, result) : result;
      };
      seen[route] = normalizer(rig.base)(await script(call));
      await link.close();
    }

    expect(seen).toEqual(Object.fromEntries(routes.map((route) => [route, seen.local])));
  });
};
