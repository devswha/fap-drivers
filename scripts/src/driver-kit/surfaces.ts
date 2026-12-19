import { capabilitiesProblem } from "./capabilities.ts";
import type { Driver, Surface } from "./contract.ts";

export const DEFAULT_SURFACE = "default";

// The surfaces ownSurface made: the driver's own code, where a thread created before surfaces ran.
const OWN = new WeakSet<Surface>();

/** A surface made from a driver's own fields, as a driver file lists its existing code. */
export const ownSurface = (driver: Driver, id: string, fork?: Surface["fork"]): Surface => {
  const made: Surface = {
    id,
    ...(fork === undefined ? {} : { fork }),
    label: driver.label,
    capabilities: driver.capabilities,
    locate: driver.locate,
    open: driver.open,
    ...(driver.models === undefined ? {} : { models: driver.models }),
    ...(driver.prepare === undefined ? {} : { prepare: driver.prepare }),
    ...(driver.interrupt_idle === undefined ? {} : { interrupt_idle: driver.interrupt_idle }),
    ...(driver.close_thread === undefined ? {} : { close_thread: driver.close_thread }),
    ...(driver.reconfigure === undefined ? {} : { reconfigure: driver.reconfigure }),
  };
  OWN.add(made);
  return made;
};

/** A driver's surfaces in order; one without the field is its own fields as `default`. */
export const surfacesOf = (driver: Driver): readonly Surface[] =>
  driver.surfaces ?? [ownSurface(driver, DEFAULT_SURFACE)];

/** A default-only driver retains its old missing-binary behavior when it adds an opt-in UI. */
export const implicitDefault = (driver: Driver): boolean => {
  const listed = driver.surfaces;
  if (listed === undefined) return true;
  const [first, ...rest] = listed;
  return (
    first?.id === DEFAULT_SURFACE &&
    OWN.has(first) &&
    rest.length > 0 &&
    rest.every((surface) => surface.capabilities.interactive_terminal)
  );
};

/**
 * The surface a record written before surfaces runs on, by id: `default` when the driver lists
 * one, else the first surface the driver file made from its own fields with ownSurface.
 */
export const legacySurface = (driver: Driver): string => {
  const listed = driver.surfaces;
  if (listed === undefined || listed.some((surface) => surface.id === DEFAULT_SURFACE)) {
    return DEFAULT_SURFACE;
  }
  return listed.find((surface) => OWN.has(surface))?.id ?? DEFAULT_SURFACE;
};

export const findSurface = (driver: Driver, id: string): Surface | undefined =>
  surfacesOf(driver).find((surface) => surface.id === id);

/**
 * The driver as a thread on `surface` sees it: the harness's identity with that surface's
 * capabilities and hooks, so every core path that takes a driver runs the thread's surface.
 */
export const onSurface = (driver: Driver, surface: Surface): Driver => ({
  id: driver.id,
  contract_version: driver.contract_version,
  label: driver.label,
  capabilities: surface.capabilities,
  ...(surface.capabilities.interactive_terminal
    ? { default_model: "native" }
    : driver.default_model === undefined
      ? {}
      : { default_model: driver.default_model }),
  ...(driver.scrub_env === undefined ? {} : { scrub_env: driver.scrub_env }),
  // The values never stored or shown are the driver's, whichever surface runs it (code-yeongyu/fap-drivers#18).
  ...(driver.hidden_env === undefined ? {} : { hidden_env: driver.hidden_env }),
  // The interactive UI runs under hc and does not inherit the environment of the bridge.
  ...(driver.env_to_agent === false || surface.capabilities.interactive_terminal
    ? { env_to_agent: false as const }
    : {}),
  // How the harness's own interrupt reaches a turn is the driver's, whichever surface runs it.
  ...(driver.interrupt_scope === undefined ? {} : { interrupt_scope: driver.interrupt_scope }),
  locate: surface.locate,
  open: surface.open,
  ...(surface.models === undefined ? {} : { models: surface.models }),
  ...(surface.prepare === undefined ? {} : { prepare: surface.prepare }),
  ...(surface.interrupt_idle === undefined ? {} : { interrupt_idle: surface.interrupt_idle }),
  ...(surface.close_thread === undefined ? {} : { close_thread: surface.close_thread }),
  ...(surface.reconfigure === undefined ? {} : { reconfigure: surface.reconfigure }),
});

const ID = /^[a-z][a-z0-9-]{1,31}$/;
const REQUIRED = ["locate", "open"] as const;
const OPTIONAL = [
  "usable",
  "models",
  "account",
  "fork",
  "prepare",
  "interrupt_idle",
  "close_thread",
  "reconfigure",
  "probe",
  "sessions",
  "delete_session",
  "login",
  "logout",
] as const;

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const surfaceProblem = (value: unknown): string | undefined => {
  if (!isObject(value)) return "is not an object";
  if (typeof value["label"] !== "string") return "label is not a string";
  const missing = REQUIRED.find((name) => typeof value[name] !== "function");
  if (missing !== undefined) return `${missing} is not a function`;
  const wrong = OPTIONAL.find(
    (name) => value[name] !== undefined && typeof value[name] !== "function",
  );
  if (wrong !== undefined) return `${wrong} is not a function`;
  if (value["shared_server"] !== undefined && value["shared_server"] !== true) {
    return "shared_server is not absent or true";
  }
  const problem = capabilitiesProblem(value["capabilities"]);
  if (problem !== undefined) return problem;
  const capabilities = isObject(value["capabilities"]) ? value["capabilities"] : {};
  // A claim and its hook come together, so a caller never meets a claim nothing can answer.
  for (const name of ["account", "fork"] as const) {
    if ((capabilities[name] === true) !== (value[name] !== undefined)) {
      return `${name} is present exactly when capabilities.${name} is true`;
    }
  }
  if (capabilities["models"] === "listed" && value["models"] === undefined) {
    return 'models is not a function, and capabilities.models is "listed"';
  }
  return undefined;
};

/** What is wrong with a driver's `surfaces`, or nothing when it is absent or sound. */
export const surfacesProblem = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) return "surfaces is not a non-empty list";
  const seen = new Set<string>();
  for (const [at, each] of value.entries()) {
    const id: unknown = isObject(each) ? each["id"] : undefined;
    if (typeof id !== "string" || !ID.test(id)) {
      return `surfaces[${at}].id ${JSON.stringify(id)} is not valid`;
    }
    if (seen.has(id)) return `surfaces[${at}].id "${id}" is not unique`;
    seen.add(id);
    const problem = surfaceProblem(each);
    if (problem !== undefined) return `surfaces[${at}] (${id}): ${problem}`;
  }
  return undefined;
};
