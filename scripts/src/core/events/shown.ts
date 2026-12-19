import { APPROVAL_KINDS, type ApprovalKind } from "../../driver-kit/approvals.ts";
import { asText, isRecord, type Json } from "../disk/files.ts";
import type { RequestDigestFields } from "./request-digest.ts";
import { escapedText, isShowable, requestText } from "./request-text.ts";
import {
  DEPTH_MAX,
  fitsJson,
  httpUrl,
  ID_MAX,
  META_MAX,
  REQUEST_MAX,
  RUN_MAX,
  TooLargeOrDeep,
  URL_MAX,
  walkRequest,
} from "./shown-bounds.ts";
import type { VocabularyBody } from "./vocabulary.ts";

export { DEPTH_MAX, httpUrl, ID_MAX, META_MAX, REQUEST_MAX, RUN_MAX, URL_MAX };

export type UnshowableNotice = {
  readonly path: string;
  readonly reason: string;
};

export type BoundedRequest = Omit<
  Extract<VocabularyBody, { readonly kind: "request" }>,
  "kind" | "request_id" | "digest" | "blocking" | "deadline" | "fallback"
> & {
  readonly _meta?: Json;
};

const safeOptions = (raw: unknown): readonly Json[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const kept: Json[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const option_id = asText(item["option_id"]);
    const option_kind = asText(item["option_kind"]);
    const name = requestText(item["name"]);
    if (
      option_id === undefined ||
      option_id === "" ||
      option_id.length > ID_MAX ||
      !isShowable(option_id) ||
      option_kind === undefined ||
      option_kind === "" ||
      !isShowable(option_kind) ||
      name === undefined
    )
      continue;
    const meta = item["_meta"];
    kept.push({
      option_id,
      name,
      option_kind,
      ...(isRecord(meta) && fitsJson(meta, META_MAX)
        ? (() => {
            try {
              const cleaned = walkRequest(meta, false, true);
              return fitsJson(cleaned, META_MAX) ? { _meta: cleaned } : {};
            } catch {
              return {};
            }
          })()
        : {}),
    });
  }
  return kept.length > 0 && fitsJson(kept, META_MAX * 4) ? kept : undefined;
};

const safeRequestId = (value: unknown): string | undefined => {
  const id = asText(value);
  if (id === undefined || id === "") return undefined;
  return isShowable(id) && id.length <= ID_MAX ? id : escapedText(id).slice(0, ID_MAX);
};

const unshowableEnvelope = (raw: Json, notice: UnshowableNotice): Json => {
  const kind = raw["request_kind"];
  const request_kind =
    kind === "permission" || kind === "question" || kind === "elicitation" ? kind : "permission";
  const request_id = safeRequestId(raw["request_id"]);
  const title = requestText(raw["title"]) ?? "a request";
  const approval = asText(raw["approval_kind"]);
  const blocking = typeof raw["blocking"] === "boolean" ? raw["blocking"] : true;
  const deadline = asText(raw["deadline"]);
  const digest = asText(raw["digest"]);
  const options = safeOptions(raw["options"]);
  const fallback = isRecord(raw["fallback"]) ? raw["fallback"] : undefined;
  const envelope: Record<string, unknown> = {
    ...(request_id === undefined ? {} : { request_id }),
    request_kind,
    ...(approval !== undefined && isShowable(approval) ? { approval_kind: approval } : {}),
    title,
    ...(options === undefined ? {} : { options }),
    blocking,
    ...(deadline !== undefined && isShowable(deadline) ? { deadline } : {}),
    ...(fallback !== undefined && fitsJson(fallback, META_MAX) ? { fallback } : {}),
    ...(digest !== undefined && isShowable(digest) ? { digest } : {}),
    unshowable: {
      path: (requestText(notice.path) ?? "request").slice(0, ID_MAX),
      reason: requestText(notice.reason) ?? "request cannot be shown safely",
    },
  };
  const description = notice.path.startsWith("description")
    ? undefined
    : requestText(raw["description"]);
  if (description !== undefined && fitsJson({ ...envelope, description }, REQUEST_MAX)) {
    envelope["description"] = description;
  }
  return envelope;
};

const toBoundedRequest = (raw: Json): BoundedRequest => {
  const approval = asText(raw["approval_kind"]);
  const approval_kind: ApprovalKind | undefined = APPROVAL_KINDS.find((k) => k === approval);
  const description = asText(raw["description"]);
  const options = Array.isArray(raw["options"]) ? raw["options"].filter(isRecord) : undefined;
  const url = asText(raw["url"]);
  const unshowable = isRecord(raw["unshowable"])
    ? {
        path: asText(raw["unshowable"]["path"]) ?? "request",
        reason: asText(raw["unshowable"]["reason"]) ?? "request cannot be shown safely",
      }
    : undefined;
  return {
    request_kind: asText(raw["request_kind"]) ?? "permission",
    ...(approval_kind === undefined ? {} : { approval_kind }),
    title: asText(raw["title"]) ?? "a request",
    ...(description === undefined ? {} : { description }),
    ...(isRecord(raw["subject"]) ? { subject: raw["subject"] } : {}),
    ...(options === undefined ? {} : { options }),
    ...(isRecord(raw["schema"]) ? { schema: raw["schema"] } : {}),
    ...(url === undefined ? {} : { url }),
    ...(isRecord(raw["_meta"]) ? { _meta: raw["_meta"] } : {}),
    ...(unshowable === undefined ? {} : { unshowable }),
  };
};

/** Enforces bounds on a request before it is written to the event log. */
export const boundRequest = (input: unknown): BoundedRequest => {
  const raw = isRecord(input) ? input : {};
  if (isRecord(raw["unshowable"])) {
    return toBoundedRequest(
      unshowableEnvelope(raw, {
        path: asText(raw["unshowable"]["path"]) ?? "request",
        reason: asText(raw["unshowable"]["reason"]) ?? "request cannot be shown safely",
      }),
    );
  }
  try {
    const bounded = walkRequest(raw, false, false);
    const sanitized = walkRequest(bounded, true, true);
    const size = JSON.stringify(sanitized).length;
    if (size > REQUEST_MAX) {
      return toBoundedRequest(
        unshowableEnvelope(raw, {
          path: "request",
          reason: `too large to show: request is ${size} characters, over REQUEST_MAX (${REQUEST_MAX})`,
        }),
      );
    }
    return toBoundedRequest(bounded);
  } catch (error) {
    if (error instanceof TooLargeOrDeep) {
      return toBoundedRequest(
        unshowableEnvelope(raw, { path: error.message, reason: error.reason }),
      );
    }
    throw error;
  }
};

/** Cleans and escapes a request for any reader (thread_read, events, watch, ACP face). */
export const sanitizeRequest = (raw: Json): Json & RequestDigestFields => {
  if (isRecord(raw["unshowable"])) {
    const envelope = unshowableEnvelope(raw, {
      path: asText(raw["unshowable"]["path"]) ?? "request",
      reason: asText(raw["unshowable"]["reason"]) ?? "request cannot be shown safely",
    });
    return {
      ...(typeof raw["seq"] === "number" ? { seq: raw["seq"] } : {}),
      ...(asText(raw["turn_id"]) === undefined ? {} : { turn_id: raw["turn_id"] }),
      ...(asText(raw["at"]) === undefined ? {} : { at: raw["at"] }),
      ...(raw["v"] === 2 ? { v: 2 } : {}),
      ...(raw["kind"] === "request" ? { kind: "request" } : {}),
      ...envelope,
      request_kind: asText(envelope["request_kind"]) ?? "permission",
      title: asText(envelope["title"]) ?? "a request",
    };
  }
  try {
    const sanitized = walkRequest(raw, true, true);
    const size = JSON.stringify(sanitized).length;
    if (size > REQUEST_MAX) {
      return sanitizeRequest({
        ...raw,
        unshowable: {
          path: "request",
          reason: `too large to show: request is ${size} characters, over REQUEST_MAX (${REQUEST_MAX})`,
        },
      });
    }
    return {
      ...sanitized,
      request_kind: asText(sanitized["request_kind"]) ?? "permission",
      title: asText(sanitized["title"]) ?? "a request",
    };
  } catch (error) {
    if (error instanceof TooLargeOrDeep) {
      return sanitizeRequest({
        ...raw,
        unshowable: { path: error.message, reason: error.reason },
      });
    }
    throw error;
  }
};
