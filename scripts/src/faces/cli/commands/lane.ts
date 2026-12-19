import { callCommand } from "../people.ts";

export const usage = `  cli.ts lane <verb> [--flags]
                            send (the address line and standing rules put first, --dry-run to
                            see the body), accept (a worker's report: done or why not), report
                            (how many sends carried the rules): lane --help lists the verbs`;

export const run = callCommand("lane");
