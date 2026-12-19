import { readFileSync } from "node:fs";
import { eventsFile } from "../core/events.ts";
import { parseEvent } from "../core/transcript.ts";
import { acpBench, calls, onV2, paramsOf, resumable, surfaceOf, surfaceRow } from "./acp-kit.ts";
import { expectOk, judge, probe, required, startThread, type Check } from "./clause.ts";

// A11: signing in and out through the methods the agent offers.

// Sign-in: an agent method is sent as authenticate, a terminal method runs nothing, and sign-out
// goes only to an agent that advertises it.
export const account: Check = async (kit) => {
  const methods = [
    { id: "key", name: "Key" },
    {
      id: "tui",
      name: "Terminal",
      type: "terminal",
      args: ["--login"],
      env: { NODE_OPTIONS: "--x", MODE: "a" },
    },
  ];
  // v1 signs in by authenticate and offers logout by a capability; v2 has auth/login and
  // auth/logout for every agent with a sign-in method.
  const [signIn, signOut] = onV2(kit) ? ["auth/login", "auth/logout"] : ["authenticate", "logout"];
  const bench = acpBench(kit, "account", {
    caps: onV2(kit) ? {} : { auth: { logout: {} } },
    auth_methods: methods,
  });
  await bench.serving;
  const agent = await bench.client.account_login({
    harness: kit.driver.id,
    surface: surfaceOf(kit),
  });
  const terminal = await bench.client.account_login({
    harness: kit.driver.id,
    surface: surfaceOf(kit),
    method_id: "tui",
  });
  const out = await bench.client.account_logout({
    harness: kit.driver.id,
    surface: surfaceOf(kit),
  });
  const bare = acpBench(kit, "no-logout", { caps: {}, auth_methods: onV2(kit) ? [] : methods });
  await bare.serving;
  const refused = await bare.client.account_logout({
    harness: kit.driver.id,
    surface: surfaceOf(kit),
  });
  return judge(
    [
      [
        agent.kind === "ok" && agent["method_type"] === "agent",
        "an agent method was not signed in",
      ],
      [
        paramsOf(calls(bench.facts(), signIn)[0])["methodId"] === "key",
        "authenticate named no method",
      ],
      [
        terminal.kind === "ok" &&
          terminal["method_type"] === "terminal" &&
          calls(bench.facts(), signIn).length === 1,
        "a terminal method was sent to the agent",
      ],
      [
        terminal.kind === "ok" &&
          JSON.stringify(terminal["argv"]).endsWith(`"--login"]`) &&
          JSON.stringify(terminal["env"]) === JSON.stringify({ NODE_OPTIONS: "--x", MODE: "a" }) &&
          JSON.stringify(terminal["flagged"]) === JSON.stringify(["NODE_OPTIONS"]),
        `a terminal method answered ${JSON.stringify(terminal)}`,
      ],
      [out.kind === "ok" && calls(bench.facts(), signOut).length === 1, "logout was not sent"],
      [
        refused.kind === "error" && calls(bare.facts(), signOut).length === 0,
        "an agent without logout was asked to",
      ],
    ],
    "sign-in by an agent method, a terminal method answered and not run, sign-out when advertised",
  );
};

// The sign-in state: read through auth/status by harnesses({ account: true }) only from an agent
// that advertises it, and a sign-out the agent announces (auth/status_update) said as a notice.
export const status: Check = async (kit) => {
  const signedOut = {
    jsonrpc: "2.0",
    method: "auth/status_update",
    params: { state: "unauthenticated" },
  };
  const bench = acpBench(kit, "auth-status", {
    caps: onV2(kit) ? { auth: { status: {} } } : { ...resumable(kit), auth: { status: {} } },
    auth_state: "unauthenticated",
    notices: [signedOut],
  });
  await bench.serving;
  const row = expectOk(await bench.client.harnesses({ account: true }), "harnesses").harnesses.find(
    (each) => each.id === kit.driver.id,
  );
  const offered = (await surfaceRow(bench, kit.driver.id, surfaceOf(kit)))?.capabilities.account;
  const thread = await startThread(kit, bench, { prompt: probe("auth-status") });
  required(await bench.result(thread, "t0001"), "the turn");
  const notices = readFileSync(eventsFile(bench.dir(thread)), "utf8")
    .split("\n")
    .flatMap((line) => {
      const event = parseEvent(line);
      return event?.kind === "notice" ? [event.text] : [];
    });
  const bare = acpBench(kit, "no-auth-status", { caps: onV2(kit) ? {} : resumable(kit) });
  await bare.serving;
  const plain = expectOk(
    await bare.client.harnesses({ account: true }),
    "harnesses",
  ).harnesses.find((each) => each.id === kit.driver.id);
  return judge(
    [
      [offered === true, "an agent with auth.status was not offered a sign-in read"],
      [
        row?.account?.signed_in === false,
        `the sign-in read answered ${JSON.stringify(row?.account)}`,
      ],
      [calls(bench.facts(), "auth/status").length >= 1, "auth/status was not sent"],
      [
        notices.some((text) => text.includes("signed out") && text.includes("account_login")),
        "a sign-out the agent announced was not said",
      ],
      [plain?.account === undefined, "an agent without auth.status was given a sign-in state"],
      [
        calls(bare.facts(), "auth/status").length === 0,
        "an agent without auth.status was asked it",
      ],
    ],
    "the sign-in state through auth/status when advertised; a sign-out said as a notice",
  );
};
