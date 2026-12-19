import { callCommand } from "../people.ts";

export const usage = `  cli.ts install [--ref <ref>]
                            install or update the skill on this machine at <ref> (default: the
                            tip of origin/main) and print the result as JSON`;

export const run = callCommand("install");
