import { timingSafeEqual } from "node:crypto";
import type { Settings } from "./core/env.ts";
import { fleetEvents, type FleetEvent, type FleetStreamParams } from "./core/fleet-stream.ts";
import { machineId } from "./core/origin.ts";
import { Refusal, settle, type ErrorCode } from "./core/result.ts";
import { fleetSnapshot, skillHead, type FleetParams } from "./device/fleet.ts";

// A read-only view of the fleet over HTTP for a frontend: GET only, rows only (never a message,
// a response or a transcript), on the loopback unless a bearer token guards it.

export type ServeOptions = {
  readonly host?: string;
  /** Default 7787; 0 picks a free port. */
  readonly port?: number;
  /** Every request must carry `Authorization: Bearer <token>`. Default: OMO_HARNESS_SERVE_TOKEN. */
  readonly token?: string;
  /** Passed to every stream; a test injects its clock and intervals here. */
  readonly stream?: Omit<FleetStreamParams, "signal" | "machines" | "include_archived">;
};

const LOOPBACK = ["127.0.0.1", "::1", "localhost"];
const KEEPALIVE_MS = 15_000;
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const STATUS: Partial<Record<ErrorCode, number>> = {
  invalid_arguments: 400,
  scope_denied: 401,
  not_found: 404,
  unsupported: 405,
};

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

const failure = (code: ErrorCode, message: string): Response =>
  json({ kind: "error", error: { code, message } }, STATUS[code] ?? 500);

const digest = (text: string): Buffer =>
  Buffer.from(new Bun.CryptoHasher("sha256").update(text).digest());

// Both sides are hashed first, so the comparison takes the same time whatever the lengths.
const authorized = (request: Request, token: string | undefined): boolean => {
  if (token === undefined) return true;
  const given = request.headers.get("authorization") ?? "";
  return timingSafeEqual(digest(given), digest(`Bearer ${token}`));
};

const withCors = (request: Request, response: Response): Response => {
  const origin = request.headers.get("origin");
  if (origin !== null && LOCAL_ORIGIN.test(origin)) {
    response.headers.set("Access-Control-Allow-Origin", origin);
    response.headers.set("Vary", "Origin");
  }
  return response;
};

const fleetQuery = (url: URL): FleetParams => {
  const machines = url.searchParams.get("machines");
  const listed =
    machines === null || machines === "all" || machines === "local"
      ? (machines ?? undefined)
      : machines.split(",").filter(Boolean);
  return {
    ...(listed === undefined ? {} : { machines: listed }),
    ...(url.searchParams.get("archived") === "1" ? { include_archived: true } : {}),
  };
};

const answer = async (run: () => Promise<object>): Promise<Response> => {
  const result = await settle(run);
  return result.kind === "ok" ? json(result) : failure(result.error.code, result.error.message);
};

// The stream is read only as fast as the client takes it: a frame is pulled from the fleet
// stream when the response wants one, so a slow client falls behind in the fleet stream itself,
// which then sends it one resync. While no event is due a keepalive comment goes out instead.
const events = (settings: Settings, request: Request, params: FleetStreamParams): Response => {
  const encoder = new TextEncoder();
  const stop = new AbortController();
  const signal = AbortSignal.any([request.signal, stop.signal]);
  const stream = fleetEvents(settings, { ...params, signal });
  let pending: Promise<IteratorResult<FleetEvent>> | undefined;
  const end = async (): Promise<void> => {
    stop.abort();
    await stream.return(undefined);
  };
  const body = new ReadableStream<Uint8Array>(
    {
      pull: async (controller) => {
        pending ??= stream.next();
        const timer = Promise.withResolvers<"keepalive">();
        const keepalive = setTimeout(() => timer.resolve("keepalive"), KEEPALIVE_MS);
        const step = await Promise.race([pending, timer.promise]);
        clearTimeout(keepalive);
        if (step === "keepalive") {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
          return;
        }
        pending = undefined;
        if (step.done === true) {
          controller.close();
          return;
        }
        const event = step.value;
        controller.enqueue(
          encoder.encode(
            `id: ${event.seq}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`,
          ),
        );
      },
      cancel: end,
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    },
  });
};

const route = async (
  settings: Settings,
  request: Request,
  options: ServeOptions,
): Promise<Response> => {
  if (request.method !== "GET") return failure("unsupported", "Only GET is served.");
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === "/v1/health") {
    const skill_head = await skillHead(settings);
    return json({
      ok: true,
      machine: machineId(settings.env),
      ...(skill_head === undefined ? {} : { skill_head }),
    });
  }
  if (path === "/v1/fleet") return answer(() => fleetSnapshot(settings, fleetQuery(url)));
  if (path === "/v1/fleet/events") {
    return events(settings, request, { ...options.stream, ...fleetQuery(url) });
  }
  const node = /^\/v1\/nodes\/([^/]+)\/([^/]+)$/.exec(path);
  if (node !== null) {
    const [, machine = "", thread = ""] = node;
    // The whole fleet, so the node keeps the children and chain the overview shows for it.
    const snapshot = await fleetSnapshot(settings, { include_archived: true });
    const found = snapshot.nodes.find((each) => each.id === `${machine}/${thread}`);
    return found === undefined
      ? failure("not_found", `No thread ${machine}/${thread} in the fleet.`)
      : json(found);
  }
  return failure("not_found", `No route ${path}.`);
};

/**
 * Serves the fleet read-only. A host off the loopback is refused unless a token is set; with a
 * token every request needs `Authorization: Bearer <token>`.
 */
export const serve = (settings: Settings, options: ServeOptions = {}) => {
  const host = options.host ?? "127.0.0.1";
  const given = options.token ?? settings.env["OMO_HARNESS_SERVE_TOKEN"];
  // A blank token guards nothing, so it counts as none.
  const token = given === undefined || given.trim() === "" ? undefined : given;
  if (!LOOPBACK.includes(host) && token === undefined) {
    throw new Refusal("scope_denied", `Serving on ${host} needs OMO_HARNESS_SERVE_TOKEN.`, {
      next_action: "Bind 127.0.0.1, or set OMO_HARNESS_SERVE_TOKEN and send it as a bearer token.",
    });
  }
  return Bun.serve({
    hostname: host,
    port: options.port ?? 7787,
    // A fleet stream stays open for as long as its reader wants it.
    idleTimeout: 0,
    fetch: async (request) => {
      if (!authorized(request, token)) {
        return withCors(request, failure("scope_denied", "A bearer token is required."));
      }
      return withCors(request, await route(settings, request, options));
    },
  });
};
