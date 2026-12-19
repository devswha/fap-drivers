import { callCommand } from "../people.ts";

export const usage = `  cli.ts devices            the machines a thread can be placed on, as JSON`;

export const run = callCommand("devices");
