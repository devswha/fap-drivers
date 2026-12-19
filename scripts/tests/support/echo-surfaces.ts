import {
  approvalNotice,
  decide,
  type ApprovalKind,
  APPROVAL_KINDS,
} from "../../src/driver-kit/approvals.ts";
import { appendFileSync, chmodSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Refusal } from "../../src/core/primitives/result.ts";
import type {
  Conversation,
  Host,
  Driver,
  DriverKit,
  ThreadContext,
  Surface,
  TurnInput,
  TurnIo,
} from "../../src/driver-kit/contract.ts";
import type { RpcSpec } from "../../src/driver-kit/specs.ts";
import { ownSurface } from "../../src/driver-kit/surfaces.ts";
import { printSpec, rpcSpec, type Echo } from "./echo-driver.ts";

// A driver with two surfaces over fake-echo: `live`, an rpc conversation that claims every
// surface feature, and `print`, the echo print driver's own fields. FAP_DRIVERS_ECHO_T_LIVE_OFF
// switches `live` off; with FAP_DRIVERS_ECHO_T_SHARED set, `live` behaves as a shared server and
// refuses a client that was handed an env. The switches its probes read are facts of the machine,
// so they are named as this SDK's machine settings (FAP_DRIVERS_*), which no client hands over:
// a probe never sees what a caller handed.

// A switch of this fake is on when it is set to anything.
const switchedOn = (env: Readonly<Record<string, string | undefined>>, name: string): boolean =>
  (env[name] ?? "") !== "";

const note = (host: Host, what: string): void => {
  const file = host.env["FAP_DRIVERS_ECHO_T_ASKED"];
  if (file !== undefined) appendFileSync(file, `${what}\n`);
};

const isKind = (value: unknown): value is ApprovalKind =>
  APPROVAL_KINDS.some((kind) => kind === value);

// The model and level ride every prompt frame, so the conversation the runner holds is never
// restarted for a change: the inner rpc driver always sees the values the child started with.
const liveSpec = (thread: ThreadContext, current: () => TurnInput | undefined): RpcSpec<Echo> => ({
  ...rpcSpec,
  command: (context, ref) => {
    const made = rpcSpec.command(context, ref);
    return { ...made, env: { ...made.env, ECHO_SURFACE: "live" } };
  },
  id: "echo-t",
  label: "Echo surfaces",
  prompt: (turn, id) => {
    const asked = current() ?? turn;
    return {
      send: {
        type: "prompt",
        id,
        message: turn.message,
        model: asked.model,
        reasoning: asked.reasoning ?? null,
      },
      ack: (frame) => (frame["type"] === "ack" && frame["id"] === id ? "active" : undefined),
    };
  },
  answer: (frame) => {
    const kind = frame["kind"];
    if (frame["type"] !== "approval" || !isKind(kind)) return undefined;
    const decision = decide(thread.preset, kind);
    return {
      reply: { type: "approval_reply", id: frame["id"], decision },
      notice: approvalNotice(thread.preset, kind, decision),
    };
  },
});

const liveOpen =
  (kit: DriverKit, restart: boolean) =>
  (thread: ThreadContext): Conversation => {
    let current: TurnInput | undefined;
    let first: TurnInput | undefined;
    const inner = kit.rpcDriver(liveSpec(thread, () => current)).open(thread);
    return {
      ...inner,
      run: (turn, io) => {
        current = turn;
        first ??= turn;
        const launched = restart ? turn : first;
        const { reasoning } = launched;
        const held: TurnInput = {
          turn_id: turn.turn_id,
          message: turn.message,
          model: launched.model,
          ...(reasoning === undefined ? {} : { reasoning }),
        };
        return inner.run(held, io);
      },
    };
  };

const live = (kit: DriverKit, own: Driver, restart: boolean): Surface => ({
  id: "live",
  label: "Echo live",
  capabilities: {
    ...own.capabilities,
    steer: true,
    fork: true,
    account: true,
    live_reconfigure: true,
  },
  locate: own.locate,
  usable: (host, _binary, client) => {
    const probed = host.env["FAP_DRIVERS_ECHO_T_PROBED"];
    if (probed !== undefined) appendFileSync(probed, "live\n");
    if (switchedOn(host.env, "FAP_DRIVERS_ECHO_T_LIVE_OFF")) {
      return Promise.resolve({ ok: false, reason: "switched_off", next_action: "Unset it." });
    }
    if (switchedOn(host.env, "FAP_DRIVERS_ECHO_T_SHARED") && client.env_given) {
      return Promise.resolve({ ok: false, reason: "env_not_shared" });
    }
    return Promise.resolve({ ok: true });
  },
  // FAP_DRIVERS_ECHO_T_ASKED names a file each question to the surface is noted in, as a server notes a connection.
  account: (host) => {
    note(host, "account");
    return Promise.resolve({ signed_in: true, kind: "api_key" });
  },
  // Names stay free (nothing is checked at create), yet the surface can list them.
  models: (host) => {
    note(host, "models");
    return Promise.resolve([{ id: "m1" }, { id: "m2" }]);
  },
  // The fake binary copies the session and records the copy, as a harness's fork call would.
  fork: async (source) => {
    const child = Bun.spawn([source.binary, "fork", source.session?.id ?? ""], {
      env: Object.fromEntries(
        Object.entries(source.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const [id] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    // ECHO_T_FORK_THROW: the copy is made, then the reply is lost.
    if (source.env["ECHO_T_FORK_THROW"] === "not_found")
      throw new Refusal("not_found", "The copied session disappeared.", {
        next_action: "Retry with a new key.",
      });
    if (switchedOn(source.env, "ECHO_T_FORK_THROW")) throw new Error("the fork reply was lost");
    const drafts = source.env["ECHO_T_BLOCK_DRAFT"];
    if (drafts) {
      for (const dir of readdirSync(drafts))
        if (!existsSync(join(drafts, dir, "thread.json"))) chmodSync(join(drafts, dir), 0o555);
    }
    return { id };
  },
  open: liveOpen(kit, restart),
});

const make = (kit: DriverKit, restart: boolean, shared = false): Driver => {
  // Print launches name no surface: an absent field is the driver's legacy surface, "print".
  const own: Driver = { ...kit.printDriver(printSpec("echo-t")), label: "Echo surfaces" };
  const first = live(kit, own, restart);
  return {
    ...own,
    surfaces: [shared ? { ...first, shared_server: true } : first, ownSurface(own, "print")],
  };
};

export const driver = (kit: DriverKit): Driver => make(kit, false);

// Claims live_reconfigure but starts a new child that resumes the session on every change.
export const driverRestarting = (kit: DriverKit): Driver => make(kit, true);

// Neither surface finds a binary: a create can run on none of them.
export const driverUnlocated = (kit: DriverKit): Driver => {
  const made = make(kit, false);
  const own = { ...made, locate: () => undefined };
  return {
    ...own,
    surfaces: (made.surfaces ?? []).map((surface) =>
      surface.id === "print" ? ownSurface(own, "print") : { ...surface, locate: () => undefined },
    ),
  };
};

// `live` as a surface that attaches to a server other clients share.
export const driverShared = (kit: DriverKit): Driver => make(kit, false, true);

// A shared surface whose recovery claims the cut turn succeeded without collecting it from the
// server: a pass by luck, which C13 must fail.
export const driverSharedLucky = (kit: DriverKit): Driver => {
  const made = make(kit, false, true);
  return {
    ...made,
    surfaces: (made.surfaces ?? []).map((surface) =>
      surface.id === "live"
        ? {
            ...surface,
            open: (thread) => ({
              ...surface.open(thread),
              recover: () => Promise.resolve({ status: "success", response: "lucky" }),
            }),
          }
        : surface,
    ),
  };
};

// A shared surface whose runner never persists the session its turns run in, so a runner cut
// before that persist leaves nothing to resume the cut turn from.
export const driverSharedNoRef = (kit: DriverKit): Driver => {
  const made = make(kit, false, true);
  const withheld = (io: TurnIo): TurnIo =>
    new Proxy(io, {
      get: (target, key) => (key === "session" ? () => {} : Reflect.get(target, key)),
    });
  return {
    ...made,
    surfaces: (made.surfaces ?? []).map((surface) =>
      surface.id === "live"
        ? {
            ...surface,
            open: (thread) => {
              const opened = surface.open(thread);
              return { ...opened, run: (turn, io) => opened.run(turn, withheld(io)) };
            },
          }
        : surface,
    ),
  };
};

// One declared surface, `live`, which FAP_DRIVERS_ECHO_T_LIVE_OFF switches off: a declared refusal stands.
export const driverSolo = (kit: DriverKit): Driver => {
  const made = make(kit, false);
  return { ...made, surfaces: (made.surfaces ?? []).filter((surface) => surface.id === "live") };
};

// The driver's own code as a shared `default`, beside a surface that is never found: an
// env-given client may not record it, and none of its hooks may run for that client.
export const driverSharedDefault = (kit: DriverKit): Driver => {
  const made = make(kit, false);
  const own = ownSurface(made, "default");
  return {
    ...made,
    surfaces: [
      { ...own, id: "absent", locate: () => undefined },
      {
        ...own,
        shared_server: true,
        locate: (host) => {
          note(host, "locate");
          return own.locate(host);
        },
      },
    ],
  };
};

// `live` whose resumed runner quietly runs the print surface instead: a pin kept only on paper.
export const driverSwitching = (kit: DriverKit): Driver => {
  const made = make(kit, false);
  const print = made.surfaces?.find((surface) => surface.id === "print");
  return {
    ...made,
    surfaces: (made.surfaces ?? []).map((surface) =>
      surface.id === "live" && print !== undefined
        ? {
            ...surface,
            open: (thread) =>
              thread.session === undefined ? surface.open(thread) : print.open(thread),
          }
        : surface,
    ),
  };
};
