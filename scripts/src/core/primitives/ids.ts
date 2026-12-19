declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

export type ThreadId = Brand<string, "ThreadId">;
export type TurnId = Brand<string, "TurnId">;

const THREAD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TURN_ID = /^t\d{4,}$/;

export const isThreadId = (value: string): value is ThreadId => THREAD_ID.test(value);
export const isTurnId = (value: string): value is TurnId => TURN_ID.test(value);

export const ThreadId = (value: string): ThreadId => {
  if (isThreadId(value)) return value;
  throw new TypeError(`"${value}" is not a thread id`);
};

export const TurnId = (value: string): TurnId => {
  if (isTurnId(value)) return value;
  throw new TypeError(`"${value}" is not a turn id`);
};

// Slot numbers are padded to at least four digits, not capped at four. Compare
// widths first so even ids wider than a safe integer keep their creation order.
export const compareTurnIds = (left: TurnId, right: TurnId): number => {
  if (left.length !== right.length) return left.length - right.length;
  return left === right ? 0 : left < right ? -1 : 1;
};

export const atOrAfterTurn = (turn: TurnId, start: string): boolean =>
  isTurnId(start) ? compareTurnIds(turn, start) >= 0 : turn >= start;
