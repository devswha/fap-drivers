import type { Params } from "../../device/client-types.ts";

/**
 * What the parser hands over: thread_create's input as its schema types it (ops/fields.ts).
 * `harness` may be missing, and is refused with the id list.
 */
export type CreateInput = Params<"thread_create">;

/** A create once its harness is known. */
export type CreateParams = CreateInput & { readonly harness: string };
