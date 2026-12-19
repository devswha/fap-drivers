import { readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { capabilitiesProblem } from "./capabilities.ts";
import { CONTRACT_VERSION, type Driver, type DriverKit, type Env } from "./contract.ts";
import { acpDriver } from "./acp.ts";
import { fapDriver } from "./fap.ts";
import { parseSpec } from "./fap-spec.ts";
import { surfacesProblem } from "./surfaces.ts";

export type DriverPin = {
  readonly id: string;
  readonly origin: "builtin" | "external";
  readonly realpath?: string;
  readonly sha256?: string;
  readonly contract_version: typeof CONTRACT_VERSION;
};

export type LoadedDriver = { readonly driver: Driver; readonly pin: DriverPin };
export type Rejected = { readonly path: string; readonly reason: string };
export type Registry = {
  readonly drivers: readonly LoadedDriver[];
  readonly rejected: readonly Rejected[];
};

export type LoadOptions = {
  readonly builtin_dir?: string;
  readonly env?: Env;
  readonly home?: string;
  readonly kit: DriverKit;
};

const ID = /^[a-z][a-z0-9-]{1,31}$/;
const REQUIRED = ["locate", "open"] as const;
const OPTIONAL = ["models", "prepare", "interrupt_idle", "close_thread", "reconfigure"] as const;

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFactory = (value: unknown): value is (kit: DriverKit) => unknown =>
  typeof value === "function";

const driverProblem = (value: unknown): string | undefined => {
  if (!isObject(value)) return "driver(kit) did not return an object";
  const id = value["id"];
  if (typeof id !== "string" || !ID.test(id)) return `id ${JSON.stringify(id)} is not valid`;
  if (value["contract_version"] !== CONTRACT_VERSION) {
    return `contract_version ${JSON.stringify(value["contract_version"])} is not ${CONTRACT_VERSION}`;
  }
  if (typeof value["label"] !== "string") return "label is not a string";
  const missing = REQUIRED.find((name) => typeof value[name] !== "function");
  if (missing !== undefined) return `${missing} is not a function`;
  const wrong = OPTIONAL.find(
    (name) => value[name] !== undefined && typeof value[name] !== "function",
  );
  if (wrong !== undefined) return `${wrong} is not a function`;
  if (value["default_model"] !== undefined && typeof value["default_model"] !== "string") {
    return "default_model is not a string";
  }
  const scrub = value["scrub_env"];
  if (
    scrub !== undefined &&
    !(Array.isArray(scrub) && scrub.every((name: unknown) => typeof name === "string"))
  ) {
    return "scrub_env is not a list of names";
  }
  const problem = capabilitiesProblem(value["capabilities"]);
  if (problem !== undefined) return problem;
  // A listed harness must say what it lists, or every model name would be taken unchecked.
  const capabilities = value["capabilities"];
  if (
    isObject(capabilities) &&
    capabilities["models"] === "listed" &&
    value["models"] === undefined
  ) {
    return 'models is not a function, and capabilities.models is "listed"';
  }
  return surfacesProblem(value["surfaces"]);
};

const isDriver = (value: unknown): value is Driver => driverProblem(value) === undefined;

const sourcesIn = async (dir: string): Promise<string[]> => {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isObject(error) && error["code"] === "ENOENT") return [];
    throw error;
  }
  return names
    .filter((name) => name.endsWith(".ts") || name.endsWith(".json"))
    .sort()
    .map((name) => join(dir, name));
};

type Made = { readonly driver: Driver } | { readonly reason: string };

// A `.json` file is a FAP spec (fap-spec.ts): the agent needs no code here, only the protocol.
const fromSpec = async (path: string, kit: DriverKit): Promise<Made> => {
  const spec = parseSpec(await readFile(path, "utf8"));
  return "reason" in spec
    ? { reason: `FAP spec: ${spec.reason}` }
    : { driver: spec.wire === "acp" ? acpDriver(spec, kit) : fapDriver(spec, kit) };
};

const make = async (path: string, kit: DriverKit): Promise<Made> => {
  if (path.endsWith(".json")) return fromSpec(path, kit);
  let module: unknown;
  try {
    module = await import(path);
  } catch (error) {
    return { reason: `import failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  const factory = isObject(module) ? module["driver"] : undefined;
  if (!isFactory(factory)) return { reason: "no named export `driver` that is a function" };
  let made: unknown;
  try {
    made = factory(kit);
  } catch (error) {
    return {
      reason: `driver(kit) threw: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return isDriver(made) ? { driver: made } : { reason: driverProblem(made) ?? "not a driver" };
};

const externalPin = async (path: string, id: string): Promise<DriverPin> => ({
  id,
  origin: "external",
  realpath: await realpath(path),
  sha256: await sha256Of(path),
  contract_version: CONTRACT_VERSION,
});

const builtinDir = (dir: string | undefined): string =>
  dir ?? join(import.meta.dir, "..", "drivers");

const sha256Of = async (path: string): Promise<string> =>
  new Bun.CryptoHasher("sha256").update(await readFile(path)).digest("hex");

export type Pinned = { readonly driver: Driver } | { readonly reason: string };

// A runner loads exactly the driver its thread was created with: a built-in by id, an external
// file by its recorded path and only while its content still hashes to the recorded value.
export const loadPinned = async (
  pin: DriverPin,
  kit: DriverKit,
  builtin_dir?: string,
): Promise<Pinned> => {
  if (pin.origin === "builtin") {
    for (const path of await sourcesIn(builtinDir(builtin_dir))) {
      const made = await make(path, kit);
      if ("driver" in made && made.driver.id === pin.id) return made;
    }
    return { reason: `no built-in driver "${pin.id}"` };
  }
  if (pin.realpath === undefined) return { reason: "the external driver pin has no path" };
  let digest: string;
  try {
    digest = await sha256Of(pin.realpath);
  } catch (error) {
    if (isObject(error) && error["code"] === "ENOENT") {
      return { reason: `${pin.realpath} no longer exists` };
    }
    throw error;
  }
  if (digest !== pin.sha256)
    return { reason: `${pin.realpath} changed since the thread was created` };
  const made = await make(pin.realpath, kit);
  if (!("driver" in made)) return made;
  return made.driver.id === pin.id
    ? made
    : { reason: `${pin.realpath} now defines "${made.driver.id}"` };
};

// Built-ins load first, so a later file can never take a built-in id.
export const loadDrivers = async (options: LoadOptions): Promise<Registry> => {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const builtin = builtinDir(options.builtin_dir);
  const folders = [
    join(home, ".config", "omo-harness", "drivers"),
    // A relative folder is taken from the working directory; imported as given it would name a package.
    ...(env["OMO_HARNESS_DRIVERS"] ?? "")
      .split(delimiter)
      .filter((dir) => dir !== "")
      .map((dir) => resolve(dir)),
  ];
  const sources = [
    ...(await sourcesIn(builtin)).map((path) => ({ path, external: false })),
    ...(await Promise.all(folders.map(sourcesIn))).flat().map((path) => ({ path, external: true })),
  ];
  const drivers: LoadedDriver[] = [];
  const rejected: Rejected[] = [];
  for (const { path, external } of sources) {
    const made = await make(path, options.kit);
    if (!("driver" in made)) {
      rejected.push({ path, reason: made.reason });
      continue;
    }
    const { id } = made.driver;
    if (drivers.some((loaded) => loaded.pin.id === id)) {
      rejected.push({ path, reason: `id "${id}" is already taken` });
      continue;
    }
    const pin: DriverPin = external
      ? await externalPin(path, id)
      : { id, origin: "builtin", contract_version: CONTRACT_VERSION };
    drivers.push({ driver: made.driver, pin });
  }
  return { drivers, rejected };
};
