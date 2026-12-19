import {
  handedEnv,
  handedPlainEnv,
  handedSecretEnv,
  handedSecretNames,
  refuseEnv,
  reservedNames,
  type Settings,
} from "./env.ts";
import { collidesWithMarker, MIN_HANDED } from "../redaction/redact.ts";
import { Refusal } from "../primitives/result.ts";
import { handedValuesFor, refuseSecrets } from "../redaction/secret-parts.ts";
import { isMcpName } from "../primitives/host-names.ts";

// Characters as a reader counts them (an emoji is one), not UTF-16 units.
const characters = (value: string): number => [...new Intl.Segmenter().segment(value)].length;

/**
 * Refuses, before anything is posted, what no child can be handed safely: invalid secret shapes,
 * non-string values, reserved omo namespaces, short plain values, structural values, or marker
 * collisions.
 */
export const refuseEnvConstraints = (settings: Settings): void => {
  refuseSecrets(settings.duplicate_secrets, handedSecretEnv(settings));
  const names = settings.not_strings;
  if (names.length > 0) {
    throw new Refusal(
      "invalid_arguments",
      `connect({ env }) set ${names.join(", ")} to a value that is not a string, which no environment can hold.`,
      {
        next_action:
          "Hand string values only (the one field of a vault entry that is the credential), or connect without them.",
        details: { reason: "env_not_string", names: [...names] },
      },
    );
  }
  const reserved = reservedNames(settings);
  if (reserved.length > 0) {
    throw refuseEnv(
      "env_reserved",
      reserved,
      "Names of omo's own namespaces (OMO_*, PI_*, SENPI_*) are not handed to a child",
      "Name them outside those namespaces, or connect without them.",
    );
  }
  const short = Object.entries(handedPlainEnv(settings))
    .filter(([name]) => !isMcpName(name))
    .filter(([, value]) => value !== "" && characters(value) < MIN_HANDED)
    .map(([name]) => name)
    .sort();
  if (short.length > 0) {
    throw refuseEnv(
      "env_value_too_short",
      short,
      `A handed value shorter than ${MIN_HANDED} characters cannot be kept out of a child's output and logs without rewriting unrelated text`,
      `Hand values of at least ${MIN_HANDED} characters, or give the harness its credential another way.`,
    );
  }
  const partsOf = handedValuesFor(handedSecretNames(settings));
  const structural = Object.entries(handedEnv(settings))
    .filter(([name, value]) =>
      partsOf(name, value).some((p) => p !== "" && /^[\s,:[\]{}]+$/.test(p)),
    )
    .map(([name]) => name)
    .sort();
  if (structural.length > 0) {
    throw refuseEnv(
      "env_value_structural",
      structural,
      "A handed value written only with whitespace and JSON's structural characters (, : [ ] { }) would stand between the tokens of a JSON line, where it cannot be hidden without rewriting the line",
      "Hand a value with other characters, or give the harness its credential another way.",
    );
  }
  const collision = Object.entries(handedEnv(settings))
    .filter(([name, value]) => partsOf(name, value).some((p) => p !== "" && collidesWithMarker(p)))
    .map(([name]) => name)
    .sort();
  if (collision.length > 0) {
    throw refuseEnv(
      "env_in_marker",
      collision,
      "Masked output could spell a handed value through the display marker",
      "Choose another value or connect without it.",
    );
  }
};
