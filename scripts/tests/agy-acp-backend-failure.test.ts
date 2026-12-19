import { expect, test } from "bun:test";
import { kit } from "../src/driver-kit/kit.ts";
import { driver } from "../src/drivers/agy-acp.ts";
import { acpEngine, chunk, ioWith, THREAD, turn, update, USAGE } from "./support/acp-engine.ts";
import { scriptedChild } from "./support/scripted-rpc.ts";

// agy 1.5.18 reports a backend failure as one message chunk of its own, then ends the prompt
// `end_turn` with no usage: the frames below are the ones it sent for a refused request.
const REFUSED = "FAILED_PRECONDITION (code 400): User location is not supported for the API use.";

test("a backend failure agy reports as its closing notice ends the turn in error", async () => {
  const child = scriptedChild(
    acpEngine({
      turn: (out) => {
        out(update("usage_update", { used: 0, size: 1048576 }));
        out(chunk("agent_message_chunk", `\n⚠ ${REFUSED}\n`));
        return { stopReason: "end_turn" };
      },
    }),
  );
  const outcome = await driver(kit).open(THREAD).run(turn("go"), ioWith(child, []));

  expect(outcome).toMatchObject({
    status: "error",
    response: "",
    harness_status: "end_turn",
    error: REFUSED,
  });
});

test("a backend failure after streamed work keeps that work as the response", async () => {
  const child = scriptedChild(
    acpEngine({
      turn: (out) => {
        out(chunk("agent_message_chunk", "Looking."));
        out(chunk("agent_message_chunk", `\n⚠ ${REFUSED}\n`));
        return { stopReason: "end_turn", usage: USAGE };
      },
    }),
  );
  const outcome = await driver(kit).open(THREAD).run(turn("go"), ioWith(child, []));

  expect(outcome).toMatchObject({ status: "error", response: "Looking.", error: REFUSED });
});

test("an answer that only quotes such a notice before going on stays a success", async () => {
  const child = scriptedChild(
    acpEngine({
      turn: (out) => {
        out(chunk("agent_message_chunk", `\n⚠ ${REFUSED}\n`));
        out(chunk("agent_message_chunk", "That is the error you saw."));
        return { stopReason: "end_turn", usage: USAGE };
      },
    }),
  );
  const outcome = await driver(kit).open(THREAD).run(turn("go"), ioWith(child, []));

  expect(outcome).toMatchObject({
    status: "success",
    response: `\n⚠ ${REFUSED}\nThat is the error you saw.`,
  });
  expect(outcome).not.toHaveProperty("error");
});

test("a region-blocked closing notice carries error_kind region_blocked and next_action while keeping error verbatim", async () => {
  const child = scriptedChild(
    acpEngine({
      turn: (out) => {
        out(chunk("agent_message_chunk", `\n⚠ ${REFUSED}\n`));
        return { stopReason: "end_turn" };
      },
    }),
  );
  const outcome = await driver(kit).open(THREAD).run(turn("go"), ioWith(child, []));

  expect(outcome).toMatchObject({
    status: "error",
    error: REFUSED,
    error_kind: "region_blocked",
    next_action: expect.stringContaining("location"),
  });
});

test("a non-region closing notice does not tag region_blocked", async () => {
  const QUOTA = "RESOURCE_EXHAUSTED (code 429): Quota exceeded.";
  const child = scriptedChild(
    acpEngine({
      turn: (out) => {
        out(chunk("agent_message_chunk", `\n⚠ ${QUOTA}\n`));
        return { stopReason: "end_turn" };
      },
    }),
  );
  const outcome = await driver(kit).open(THREAD).run(turn("go"), ioWith(child, []));

  expect(outcome).toMatchObject({ status: "error", error: QUOTA });
  expect(outcome.error_kind).toBeUndefined();
});
