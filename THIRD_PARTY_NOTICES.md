# Third-party notices

This repository uses data from the projects below. Each entry names what was used, where it is used here, and the project's licence.

## ovis

- Source: https://github.com/ovis-sh/ovis, `shared/agents/`
- Used: agent launch data (command-line flags, environment variables and tested version ranges).
  - `shared/agents/agy.json`: `--disable-telemetry` and `AGY_CLI_DISABLE_AUTO_UPDATE=1` for `agy acp`, in `scripts/src/drivers/agy-acp.ts`.
  - `shared/agents/codex.json`: the `agent-full-access` mode of codex-acp, in `scripts/examples/acp/codex-acp.json` (checked against codex-acp 2.13.0's own `session/new`, recorded in `scripts/tests/fixtures/wire/codex-acp-turn.ndjson`).
  - `shared/agents/gemini.json`: the `--acp` flag of Gemini CLI, in `scripts/examples/acp/gemini-acp.json` (checked against gemini-cli 0.72.1's `--help`).
  - `shared/agents/opencode.json`: the `opencode acp` launch, which the built-in `scripts/src/drivers/opencode.json` shares (its modes were read from OpenCode 1.19.6 itself).
- Licence: MIT

```text
MIT License

Copyright (c) 2026 devswha

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## herdr-core

- [herdr-core 0.1.23 API schema](https://github.com/herdrdev/herdr-core/blob/d21484342a1431b018f41e753b328ad049983649/schema/hc.openrpc.json), copyright herdr-core contributors
- `scripts/tools/generate-hc.ts` converts the selected OpenRPC methods into TypeScript declarations and result checks in `scripts/src/core/fleet/hc-types.ts`.
- [Apache License 2.0](references/LICENSE-herdr-core)
