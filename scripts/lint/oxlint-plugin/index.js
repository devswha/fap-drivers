import facesImportSdkOnly from "./faces-import-sdk-only.js";
import noEmDashCopy from "./no-em-dash-copy.js";
import requireSuppressionReason from "./require-suppression-reason.js";

export default {
  meta: { name: "programming" },
  rules: {
    "faces-import-sdk-only": facesImportSdkOnly,
    "no-em-dash-copy": noEmDashCopy,
    "require-suppression-reason": requireSuppressionReason,
  },
};
