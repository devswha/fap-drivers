import type { Driver, DriverKit } from "../../src/driver-kit/contract.ts";
import { driver as echo } from "./echo-driver.ts";
import { pauseInWindow } from "./pause-gate.ts";

// The echo driver whose prepare pauses: thread_create calls prepare after its writes check and
// before it saves the record, so a create made with it waits inside that window until released.
export const driver = (kit: DriverKit): Driver => ({
  ...echo(kit),
  id: "paused",
  prepare: async () => {
    await pauseInWindow();
    return { cwd_local: true };
  },
});
