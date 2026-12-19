import effectReturn from "./effect-return.js";
import coreOwnerBoundaries from "./core-owner-boundaries.js";
import envAtTheEdge from "./env-at-the-edge.js";
import facesImportSdkOnly from "./faces-import-sdk-only.js";
import noEmDashCopy from "./no-em-dash-copy.js";
import oneHttpClient from "./one-http-client.js";
import oneEventsReader from "./one-events-reader.js";
import requireSuppressionReason from "./require-suppression-reason.js";

export default {
  meta: { name: "programming" },
  rules: {
    "effect-return": effectReturn,
    "core-owner-boundaries": coreOwnerBoundaries,
    "env-at-the-edge": envAtTheEdge,
    "faces-import-sdk-only": facesImportSdkOnly,
    "no-em-dash-copy": noEmDashCopy,
    "one-events-reader": oneEventsReader,
    "one-http-client": oneHttpClient,
    "require-suppression-reason": requireSuppressionReason,
  },
};
