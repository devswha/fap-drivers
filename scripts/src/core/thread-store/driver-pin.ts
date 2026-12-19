import { asText, isRecord } from "../disk/files.ts";
import { CONTRACT_VERSION } from "../../driver-kit/contract.ts";
import type { DriverPin } from "../../driver-kit/registry.ts";

// The driver a thread record is pinned to, read back from the record.

const ORIGINS = ["builtin", "external"] as const;

export const parsePin = (value: unknown): DriverPin | undefined => {
  if (!isRecord(value)) return undefined;
  const id = asText(value["id"]);
  const origin = ORIGINS.find((candidate) => candidate === value["origin"]);
  if (id === undefined || origin === undefined || value["contract_version"] !== CONTRACT_VERSION) {
    return undefined;
  }
  const config_home = asText(value["config_home"]);
  const realpath = asText(value["realpath"]);
  const sha256 = asText(value["sha256"]);
  return {
    id,
    origin,
    contract_version: CONTRACT_VERSION,
    ...(config_home === undefined ? {} : { config_home }),
    ...(realpath === undefined ? {} : { realpath }),
    ...(sha256 === undefined ? {} : { sha256 }),
  };
};
