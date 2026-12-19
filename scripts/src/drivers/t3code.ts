import type { Driver, DriverKit } from "../driver-kit/contract.ts";
import { T3_DEFAULT } from "./t3code/catalog.ts";
import { LABEL, t3Surface } from "./t3code/surface.ts";

// T3 Code as a harness: its threads, on any provider T3 runs, driven through the MCP server T3
// gives outside agents. One surface, `mcp`; the code lives in ./t3code/.
export const driver = (kit: DriverKit): Driver => {
  const mcp = t3Surface(kit);
  return {
    id: "t3code",
    contract_version: 1,
    label: LABEL,
    default_model: T3_DEFAULT,
    capabilities: mcp.capabilities,
    locate: mcp.locate,
    open: mcp.open,
    surfaces: [mcp],
  };
};
