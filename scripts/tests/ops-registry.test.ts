import { expect, test } from "bun:test";
import { connect } from "../sdk.ts";
import { ENV_CARRIED, HANDED_OPS } from "../src/device/remote.ts";
import { op_list } from "../src/ops/index.ts";

test("the registry advertises every wire call with its access and retry class", () => {
  const rows = op_list().map(({ name, access, retry }) => [name, access, retry].join(" "));
  expect(rows.sort()).toEqual([
    "account_login operate write",
    "account_logout operate write",
    "devices read read",
    "entity_cancel operate write",
    "env_challenge operate read",
    "env_match operate read",
    "env_state operate read",
    "fleet read read",
    "fleet_local read read",
    "harnesses read read",
    "hello read read",
    "install full write",
    "lane_accept read read",
    "lane_clean operate write",
    "lane_env_check operate read",
    "lane_keep operate write",
    "lane_report read read",
    "lane_send operate write",
    "lane_versions read read",
    "models read read",
    "request_answer operate write",
    "session_delete full write",
    "sessions read read",
    "thread_close operate write",
    "thread_config_get read read",
    "thread_config_set operate read",
    "thread_create operate write",
    "thread_interrupt operate write",
    "thread_list read read",
    "thread_read read read",
    "thread_receipt read read",
    "thread_rename operate write",
    "thread_retract operate write",
    "thread_send operate write",
    "thread_set_model operate write",
    "thread_set_reasoning operate write",
    "writes_handoff operate write",
  ]);
});

test("every op declares an input schema that renders as JSON", () => {
  for (const { name, input } of op_list()) {
    const rendered = JSON.stringify(input.json);
    expect(JSON.parse(rendered), name).toStrictEqual(input.json);
    expect(input.json, name).toMatchObject({ type: "object" });
  }
});

test("forwarded calls carry exactly the fields understood by older receivers", () => {
  const given = [
    "thread_receipt",
    "thread_create",
    "thread_send",
    "thread_interrupt",
    "sessions",
    "session_delete",
    "account_login",
    "account_logout",
    "harnesses",
    "models",
  ];
  expect(ENV_CARRIED).toEqual(given);
  expect(HANDED_OPS).toEqual([
    ...given,
    "thread_set_model",
    "thread_set_reasoning",
    "thread_close",
  ]);
});

test("an unknown call returns the refusal matched by older callers", async () => {
  const name = "no_such_op";
  expect(await connect().call(name, {})).toEqual({
    kind: "error",
    error: { code: "invalid_arguments", message: 'Unknown call "no_such_op".' },
  });
});
