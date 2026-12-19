import { expect, test } from "bun:test";
import { handedBoth, hostNames, isHostName, isMcpName } from "../src/core/primitives/host-names.ts";

const reader = () => {
  const warnings: string[] = [];
  return { warnings, names: hostNames((line) => warnings.push(line)) };
};

test("an old name set alone is read, and warns once per process naming the new one", () => {
  const { warnings, names } = reader();
  const env = { OMO_HARNESS_STATE: "/old/state" };

  const read = [names.setting(env, "FAP_DRIVERS_STATE"), names.setting(env, "FAP_DRIVERS_STATE")];

  expect({ read, warnings }).toEqual({
    read: ["/old/state", "/old/state"],
    warnings: [
      "fap-drivers: OMO_HARNESS_STATE is read for one more release; set FAP_DRIVERS_STATE instead.",
    ],
  });
});

test("the drivers folder's old name is OMO_HARNESS_DRIVERS", () => {
  const { warnings, names } = reader();

  const read = names.setting({ OMO_HARNESS_DRIVERS: "/drivers" }, "FAP_DRIVERS_PATH");

  expect({ read, warned: warnings.length }).toEqual({ read: "/drivers", warned: 1 });
});

test("with both names set the new one wins, and nothing is said", () => {
  const { warnings, names } = reader();

  const read = names.setting(
    { OMO_HARNESS_LINK: "exec", FAP_DRIVERS_LINK: "pipe" },
    "FAP_DRIVERS_LINK",
  );

  expect({ read, warnings }).toEqual({ read: "pipe", warnings: [] });
});

test("a child is told its thread and machine under both names for one release", () => {
  expect(handedBoth({ FAP_DRIVERS_THREAD: "t1", FAP_DRIVERS_MACHINE: "m" })).toEqual({
    FAP_DRIVERS_THREAD: "t1",
    FAP_DRIVERS_MACHINE: "m",
    OMO_HARNESS_THREAD: "t1",
    OMO_HARNESS_MACHINE: "m",
  });
});

test("host settings and minted MCP names are recognised under either prefix", () => {
  expect({
    host: [isHostName("FAP_DRIVERS_STATE"), isHostName("OMO_HARNESS_STATE"), isHostName("FAP_X")],
    mcp: [isMcpName("FAP_DRIVERS_MCP_a_b"), isMcpName("OMO_HARNESS_MCP_a_b"), isMcpName("X")],
  }).toEqual({ host: [true, true, false], mcp: [true, true, false] });
});
