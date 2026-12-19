import { acp, isRecord, op_list, type DeviceCalls, type Json } from "../../../sdk.ts";

const { ERRORS, RpcRefusal } = acp;

// The face reaches the host only through the SDK: one machine's client, `call` for every op and
// `events` for a thread's stream. A refusal becomes the JSON-RPC error an editor reads, with the
// FAP error body as its `data`, so nothing the host said is lost on the way.

export type FaceClient = Pick<DeviceCalls<unknown>, "call" | "events">;

const CODES: Readonly<Record<string, number>> = {
  invalid_arguments: ERRORS.invalid_params,
  not_found: ERRORS.resource_not_found,
  unsupported: ERRORS.method_not_found,
};

/** Runs one op and answers its payload, or throws its refusal as the editor's error. */
export const callOk = async (client: FaceClient, op: string, params: Json): Promise<Json> => {
  const answer = await client.call(op, params);
  if (answer.kind === "ok") return Object.fromEntries(Object.entries(answer));
  const { code, message, details } = answer.error;
  // A block the session's surface does not take is a bad prompt, not a missing method.
  const content = code === "unsupported" && details?.["reason"] === "content_unsupported";
  const said = content ? ERRORS.invalid_params : (CODES[code] ?? ERRORS.internal_error);
  throw new RpcRefusal(said, message, { ...answer.error });
};

const listed = new Map<string, ReturnType<typeof op_list>[number]>(
  op_list().map((op) => [op.name, op]),
);

/** Whether this host answers `op`, and when `field` is named, whether its input takes that field. */
export const offers = (op: string, field?: string): boolean => {
  const found = listed.get(op);
  if (found === undefined) return false;
  if (field === undefined) return true;
  const properties = isRecord(found.input) ? found.input["properties"] : undefined;
  return isRecord(properties) && Object.hasOwn(properties, field);
};

/** The refusal of a method whose call this host does not offer yet. */
export const notOffered = (method: string) =>
  new RpcRefusal(ERRORS.method_not_found, `${method} is not offered by this host.`);

/** A field of a request's params as a string, or the editor's error naming it. */
export const textParam = (params: Json, name: string): string => {
  const value = params[name];
  if (typeof value === "string" && value !== "") return value;
  throw new RpcRefusal(ERRORS.invalid_params, `${name} must be a non-empty string.`);
};
