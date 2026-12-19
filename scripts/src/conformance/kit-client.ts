import type { Harness } from "../connect.ts";
import { clientOf } from "../connect.ts";
import { resolveSettings } from "../core/env-secrets/env.ts";

// A bench always hands its client an env, which would make every client a connect({ env }) one
// and refuse each surface that attaches to a shared server. The caller the kit plays passed
// none, so the client says so; connect() itself keeps reporting what its caller did.
// The bench builds the harness's own environment (its switches and probes), which this client
// runs with as its own: nothing is handed over, so no handover rule refuses it.
// A driver that requires a field on every send (a sender) is judged with it merged into each one.
export const kitClient = (
  env: Record<string, string>,
  home: string,
  bins: Record<string, string>,
  send: Readonly<Record<string, unknown>> = {},
): Harness => {
  const client = clientOf({
    ...resolveSettings({ env, handed_env: {}, home, bins }),
    env_given: false,
  });
  return { ...client, thread_send: (params) => client.thread_send({ ...send, ...params }) };
};
