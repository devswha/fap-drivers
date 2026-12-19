import { expect, test } from "bun:test";
import { connect, op_list, type Harness, type ToolsHarness } from "../sdk.ts";
import type { Context } from "../src/ops/define.ts";
import type { inputs } from "../src/ops/fields.ts";
import type { Infer } from "../vendor/surface/index.ts";

// The calls connect() answers at its top for every machine at once; no machine's client has them.
const FLEET_WIDE = ["devices", "fleet"];

const methodsOf = (client: object): string[] => {
  const registered = new Set<string>(op_list().map(({ name }) => name));
  return Object.keys(client)
    .filter((key) => registered.has(key))
    .sort();
};

test("a client has a method for every call but the internal ones, and a machine's client lacks the fleet-wide ones", () => {
  const harness = connect();
  const offered = op_list()
    .filter(({ internal }) => !internal)
    .map(({ name }) => name)
    .sort();
  const machine = offered.filter((name) => !FLEET_WIDE.includes(name));

  expect({
    top: methodsOf(harness),
    here: methodsOf(harness.here),
    device: methodsOf(harness.device("peer")),
  }).toEqual({ top: offered, here: machine, device: machine });
});

// What a method takes that is no parameter of its call: the clock a test hands fleet(), which an op
// reads from its context, and the signal a consumer stops events() with.
type ClientSide = keyof NonNullable<Context["clock"]> | "signal";
// What a parameter type accepts, as the parser reads it: a field given undefined is left out.
type Accepted<P> = {
  -readonly [K in keyof Omit<P, ClientSide>]: Exclude<Omit<P, ClientSide>[K], undefined>;
};
type Same<A, B> = [A, keyof A] extends [B, keyof B]
  ? [B, keyof B] extends [A, keyof A]
    ? true
    : false
  : false;
// A member that takes no parameter agrees with an input that declares no field.
type Agrees<M, I> = M extends (...args: infer A) => unknown
  ? A extends readonly []
    ? [keyof I] extends [never]
      ? true
      : false
    : Same<Accepted<NonNullable<A[0]>>, Accepted<I>>
  : false;
type Named<C> = keyof C & keyof typeof inputs;
type Disagreeing<C> = {
  [K in Named<C>]: Agrees<C[K], Infer<(typeof inputs)[K]>> extends true ? never : K;
}[Named<C>];
type None<X> = [X] extends [never] ? true : X;

// `bun check` fails this file, naming the member, when a method's parameter is not its call's input.
const agreeing: [
  None<Disagreeing<Harness>>,
  None<Disagreeing<ReturnType<Harness["device"]>>>,
  None<Disagreeing<ToolsHarness>>,
  None<Disagreeing<ReturnType<ToolsHarness["device"]>>>,
] = [true, true, true, true];

test("every method takes the input its call's schema declares", () => {
  expect(agreeing).toEqual([true, true, true, true]);
});
