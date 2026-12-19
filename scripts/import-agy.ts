#!/usr/bin/env bun
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { locateBinary, resolveSettings } from "./src/core/env-secrets/env.ts";
import { importAgy, type ImportOutcome } from "./src/core/create/import-agy.ts";
import { assertNever, Refusal } from "./src/core/primitives/result.ts";
import { kit } from "./src/driver-kit/kit.ts";
import { driver } from "./src/drivers/agy.ts";

const USAGE = `Usage: bun import-agy.ts [--from <omo-agy state dir>] [--to <fap-drivers state dir>] [--dry-run]

Copies every thread of the omo-agy skill into this skill's store under the same id: its record,
its agy conversation, and every turn's request, result and transcript. The source is never changed.
--from defaults to ~/.local/state/omo-agy, --to to $FAP_DRIVERS_STATE or ~/.local/state/fap-drivers.`;

const { values } = parseArgs({
  options: {
    from: { type: "string" },
    to: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
  strict: true,
});

const lineOf = (outcome: ImportOutcome): string => {
  const label = `${outcome.thread}${outcome.name === undefined ? "" : ` ${outcome.name}`}`;
  switch (outcome.kind) {
    case "imported":
      return `imported ${label} (${outcome.turns} turns)`;
    case "would_import":
      return `would import ${label} (${outcome.turns} turns)`;
    case "already_imported":
      return `already imported ${label}`;
    case "refused":
      return `refused ${label}: ${outcome.reason}`;
    case "clash":
      return `clash ${label}: ${outcome.reason}`;
    default:
      return assertNever(outcome);
  }
};

if (values.help) {
  console.log(USAGE);
} else {
  const settings = resolveSettings();
  const binary = locateBinary(settings, driver(kit));
  try {
    const report = await importAgy({
      from: values.from ?? join(homedir(), ".local", "state", "omo-agy"),
      to: values.to ?? settings.stateDir,
      dry_run: values["dry-run"],
      ...(binary === undefined ? {} : { binary }),
    });
    for (const outcome of report.outcomes) console.log(lineOf(outcome));
    console.log(`left to import: ${report.left}`);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`${error.body.code}: ${error.message} ${error.body.next_action ?? ""}`.trim());
    process.exitCode = 2;
  }
}
