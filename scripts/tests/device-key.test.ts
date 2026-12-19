import { expect, test } from "bun:test";
import { deviceKey } from "../src/core/thread-store/origin.ts";
import { isDeviceName } from "../src/core/thread-store/target.ts";

// The machine id a device name stands for (core/thread-store/origin.ts deviceKey) is the `<device>` of every
// node id, so it is always a device name, and two machines never share one.

const BASE = `build-${"a".repeat(57)}`;

test("two names that share their first 63 characters stay two machine ids, each a device name", () => {
  const ids = [deviceKey(`${BASE}-east`), deviceKey(`${BASE}-west`)];

  expect({ distinct: new Set(ids).size, names: ids.map(isDeviceName) }).toEqual({
    distinct: 2,
    names: [true, true],
  });
});

test("a name an address can carry whole is its own machine id", () => {
  expect([
    deviceKey(BASE),
    deviceKey("Build-Box.local"),
    deviceKey("omo CLI on desk.local"),
  ]).toEqual([BASE, "build-box", "desk"]);
});
