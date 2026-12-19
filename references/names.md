# Names

One concept has one name per system. This table maps fap-drivers (and FAP, which uses its names) to dori-link and dori.bot, and to the local Dori SDK. `scripts/tools/check-names.ts` fails `bun run verify` when an op, or a field of an op at any depth, has a name that neither the FAP / fap-drivers column of the table nor the list of names in use gives. A name only another system's column gives (dori-link's `client_id`, the local SDK's `outcome`) fails, because it means something else there. A new name goes into the list of names in use, or into the table's fap-drivers column when another system has the same concept.

## Concepts across systems

| Concept | FAP / fap-drivers | dori-link / dori.bot | local Dori SDK |
|---|---|---|---|
| conversation with an agent | `thread` | `session` | `lane` (also `session`) |
| name on a conversation | `alias` | `role` | seat `role` |
| retry key | `idempotency_key` | `client_id`, `envelope_id` | `key` |
| call result | `kind` `ok` / `error`, with `code` and `next_action` | `kind` `done` / `refused` | `outcome` `ok` / `refused` / `failed` |
| send result | none | `status` `done` / `refused` / `failed` / `uncertain` / `pending` | `kind` `posted` / `refused` / `failed` |
| chat thread inside a platform | none | `where.thread` | `thread` (clashes with FAP `thread`) |
| place where people talk | none | place (`where`) | `room`, `channel` |
| channel adapter program | none | `connector`, `adapter` | watcher, adapter |
| one writer of a resource | `writes`, `writes_handoff` | none | ledger claim |
| a worker's report | `status` `delivered` / `partial` / `blocked`; done only from `lane_accept` | none | `delivered` / `partial` / `blocked` |

The local Dori `thread` and dori-link `where.thread` name a platform's reply thread, never a conversation with an agent; fap-drivers never uses `thread` for that.

## Names in use

`poll-many` is a host stream command, not a registered call. Its `active` flag means a turn is running or queued. Its optional `wake_token` identifies the writer ledger revision sampled before the read. `exec_cap` is the hc concurrent-exec refusal reason; `details.link.phase` is `not_reached`.

`defaults` controls machine defaults at create. `default_skills` and `preamble` report which defaults applied; `skills` is the merged activation order.

`session` and `session_id` here are an ACP agent's own session (thread_create's `session`, the `sessions` call), not dori-link's session.

Ops: `account_login`, `account_logout`, `devices`, `entity_cancel`, `env_challenge`, `env_match`, `env_state`, `fleet`, `fleet_local`, `harnesses`, `hello`, `install`, `lane_accept`, `lane_clean`, `lane_env_check`, `lane_keep`, `lane_report`, `lane_send`, `lane_versions`, `models`, `request_answer`, `session_delete`, `sessions`, `thread_close`, `thread_config_get`, `thread_config_set`, `thread_create`, `thread_interrupt`, `thread_list`, `thread_read`, `thread_receipt`, `thread_rename`, `thread_retract`, `thread_send`, `thread_set_model`, `thread_set_reasoning`, `writes_handoff`.

Fields, at any depth: `account`, `add_dirs`, `alias`, `all_scope`, `answer`, `answer_ms`, `args`, `artifacts`, `attachments`, `attempt`, `bundle`, `caller`, `capabilities`, `challenge`, `checks`, `client`, `command`, `comment`, `config`, `config_id`, `content`, `cursor`, `cwd`, `delivery`, `dest`, `digest`, `digests`, `dir`, `dirs`, `dry_run`, `entity`, `entity_id`, `env`, `exclude`, `expected_turn_id`, `extra_args`, `force`, `fork_from`, `from`, `graceful`, `handover`, `harness`, `headers`, `id`, `idempotency_key`, `include`, `include_archived`, `input_hash`, `inputs`, `json_schema`, `level`, `limit`, `machines`, `max_bytes`, `mcp_servers`, `mcp_values`, `memory`, `message`, `method_id`, `mode`, `model`, `name`, `names`, `now`, `option_id`, `origin`, `parent`, `paths`, `permission_preset`, `prompt`, `provider`, `reasoning`, `receipt`, `ref`, `refresh`, `reply`, `report`, `request_id`, `requests`, `resource`, `roots`, `scope`, `server`, `sender`, `session`, `session_file`, `session_id`, `shipped`, `since_days`, `skills`, `spec_ref`, `state`, `summary`, `surface`, `system_prompt`, `task`, `text`, `thread`, `timeout_ms`, `to`, `turn_id`, `type`, `unshowable`, `url`, `value`, `version`, `view`, `wait_ms`, `writes`.
