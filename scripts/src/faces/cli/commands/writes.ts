import { callCommand } from "../people.ts";

export const usage = `  cli.ts writes handoff --resource <r> --to <thread>
                            move a resource to the next writer; a refusal (not_permitted,
                            not_found) exits 1`;

export const run = callCommand("writes");
