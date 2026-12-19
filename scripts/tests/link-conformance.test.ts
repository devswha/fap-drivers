import { mock } from "bun:test";
import type { Link } from "../src/link/link.ts";

// The Link conformance kit: clauses L01 to L25, each with one observable, on every route it
// applies to (local, exec, pipe), driven by a fault pipe and a virtual clock (tests/support).
// `watch --all` reaches a device thread through linkTo, which does not choose the pipe route yet;
// the kit hands linkTo the pipe link of each device name it routes and leaves every other name to
// the real choice, captured before the module is replaced.

const linking = await import("../src/link/link.ts");
const chosen = linking.linkTo;
const routed = new Map<string, Link>();
await mock.module("../src/link/link.ts", () => ({
  ...linking,
  linkTo: (...args: Parameters<typeof chosen>) => routed.get(args[1]) ?? chosen(...args),
}));

const kit = (await import("./support/link-kit/kit.ts")).useKit();
(await import("./support/link-kit/protocol.ts")).protocolClauses(kit);
(await import("./support/link-kit/failures.ts")).failureClauses(kit);
(await import("./support/link-kit/streams.ts")).streamClauses(kit, routed);
(await import("./support/link-kit/envelope.ts")).envelopeClauses(kit);
(await import("./support/link-kit/parity.ts")).parityClauses(kit);
(await import("./support/link-kit/server.ts")).serverClauses(kit);
