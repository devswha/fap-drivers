import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { writeJson } from "../disk/files.ts";

/** A failed final index replacement must not strand the durable write-ahead entry.
 * Its existing identity remains the lookup key for this independent repair record. */
export const indexReceipt = async (write: () => Promise<void>, repair: string, value: object) => {
  try {
    await write();
  } catch (error) {
    await mkdir(dirname(repair), { recursive: true });
    await writeJson(repair, value);
    throw error;
  }
};
