import type { Env } from "../../driver-kit/contract.ts";

/**
 * This process's own environment: the machine's, as the process was started with it. Code below
 * the edge takes the settings' env or asks here, never `process.env` (lint rule env-at-the-edge),
 * so the one read of the machine is in the settings seam.
 */
export const machineEnv = (): Env => process.env;
