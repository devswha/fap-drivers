import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { requireCapability } from "../src/driver-kit/capabilities.ts";
import type { Driver, DriverKit } from "../src/driver-kit/contract.ts";
import { loadDrivers } from "../src/driver-kit/registry.ts";
import { Refusal } from "../src/core/primitives/result.ts";

const unused = (): Driver => {
  throw new Error("no factory in a registry test");
};
const kit: DriverKit = { printDriver: unused, rpcDriver: unused };

const capabilities = {
  steer: false,
  resume: true,
  fork: false,
  structured_output: "prompted",
  usage: "tokens",
  presets: ["full-access", "read-only"],
  reasoning: ["low", "high"],
  handover: "index",
  models: "free",
  placement: "local",
} as const;

const source = (
  id: string,
  version = 1,
  models = "free",
): string => `export const driver = (kit) => ({
  id: "${id}",
  contract_version: ${version},
  label: "${id}",
  capabilities: ${JSON.stringify({ ...capabilities, models })},
  locate: () => undefined,
  open: () => ({ run: async () => ({ status: "success", response: "" }), close: async () => {} }),
});
`;

let base: string;
let builtin: string;
let external: string;
let home: string;

const put = (dir: string, name: string, text: string): string => {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};

const load = () =>
  loadDrivers({ builtin_dir: builtin, home, env: { FAP_DRIVERS_PATH: external }, kit });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-registry-")));
  builtin = join(base, "builtin");
  external = join(base, "external");
  home = join(base, "home");
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

test("every driver file in the built-in folder is listed as a built-in", async () => {
  put(builtin, "alpha.ts", source("alpha"));
  put(builtin, "beta.ts", source("beta"));

  const { drivers, rejected } = await load();

  expect(drivers.map((loaded) => loaded.pin)).toEqual([
    { id: "alpha", origin: "builtin", contract_version: 1 },
    { id: "beta", origin: "builtin", contract_version: 1 },
  ]);
  expect(rejected).toEqual([]);
});

test("an external driver is pinned by its real path and the sha256 of its file", async () => {
  const path = put(external, "gamma.ts", source("gamma"));
  put(join(home, ".config", "fap-drivers", "drivers"), "delta.ts", source("delta"));

  const { drivers } = await load();

  const sha256 = new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
  expect(drivers.map((loaded) => loaded.pin.id)).toEqual(["delta", "gamma"]);
  expect(drivers[1]?.pin).toEqual({
    id: "gamma",
    origin: "external",
    realpath: path,
    sha256,
    contract_version: 1,
  });
});

test("a driver of another contract version is rejected with its path", async () => {
  const path = put(external, "future.ts", source("future", 2));

  const { drivers, rejected } = await load();

  expect(drivers).toEqual([]);
  expect(rejected).toEqual([{ path, reason: expect.stringContaining("contract_version") }]);
});

test("a driver that claims listed models without a models function is rejected naming the field", async () => {
  const path = put(external, "listed.ts", source("listed", 1, "listed"));

  const { drivers, rejected } = await load();

  expect(drivers).toEqual([]);
  expect(rejected).toEqual([{ path, reason: expect.stringContaining("models") }]);
});

test("an external driver that reuses a built-in id is rejected and the built-in wins", async () => {
  put(builtin, "alpha.ts", source("alpha"));
  const copy = put(external, "alpha.ts", source("alpha"));

  const { drivers, rejected } = await load();

  expect(drivers.map((loaded) => loaded.pin.origin)).toEqual(["builtin"]);
  expect(rejected.map((entry) => entry.path)).toEqual([copy]);
});

test("a file that throws on import or lacks the named export is rejected, not thrown", async () => {
  const broken = put(external, "a-broken.ts", 'throw new Error("boom");\n');
  const nameless = put(external, "b-nameless.ts", "export const other = 1;\n");

  const { rejected } = await load();

  expect(rejected.map((entry) => entry.path)).toEqual([broken, nameless]);
});

test("a missing built-in folder loads no driver", async () => {
  const { drivers, rejected } = await load();

  expect([drivers, rejected]).toEqual([[], []]);
});

test("an unsupported capability is refused naming what is supported", () => {
  const caught = (() => {
    try {
      requireCapability({ id: "alpha", capabilities }, { kind: "preset", preset: "auto" });
    } catch (error) {
      return error;
    }
    return undefined;
  })();

  expect(caught).toBeInstanceOf(Refusal);
  expect(caught instanceof Refusal ? caught.body : undefined).toMatchObject({
    code: "unsupported",
    details: { supported: ["full-access", "read-only"] },
  });
});

test("a relative drivers folder is taken from the working directory", async () => {
  put(external, "gamma.ts", source("gamma"));

  const { drivers, rejected } = await loadDrivers({
    builtin_dir: builtin,
    home,
    env: { FAP_DRIVERS_PATH: relative(process.cwd(), external) },
    kit,
  });

  expect(rejected).toEqual([]);
  expect(drivers.map((loaded) => loaded.pin.id)).toEqual(["gamma"]);
});
