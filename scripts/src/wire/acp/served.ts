import type { Json } from "../../core/disk/files.ts";

/** What the host answers a request of the agent's: a result, or an error it also says as a notice. */
export type Served =
  | { readonly result: Json }
  | {
      readonly error: { readonly code: number; readonly message: string };
      readonly notice: string;
    };

export const refusal = (method: string, subject: string, code: number, reason: string): Served => ({
  error: { code, message: `${reason}: ${subject}` },
  notice: `refused ${method}: ${reason}: ${subject}`,
});
