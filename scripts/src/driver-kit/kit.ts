import type { DriverKit } from "./contract.ts";
import { printDriver } from "./print.ts";
import { rpcDriver } from "./rpc.ts";

/** The kit every driver file is handed, built-in or external. */
export const kit: DriverKit = { printDriver, rpcDriver };
