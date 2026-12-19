import { openRequests } from "../../src/core/requests/requests.ts";
import type { Driver, DriverKit, TurnIo } from "../../src/driver-kit/contract.ts";
import { systemClock } from "../../src/driver-kit/rpc-answers.ts";

// A driver whose turn runs until its runner dies, and whose recovery of that turn asks one
// question and ends with the option a caller chose: a request raised in a recovered turn.

const OPTIONS = [
  { option_id: "go", name: "Go on", option_kind: "allow_once" },
  { option_id: "stop", name: "Stop", option_kind: "reject_once" },
];

const asked = async (io: TurnIo): Promise<string> => {
  const ended = new AbortController();
  const requests = openRequests({
    emit: io.emit,
    controls: io.controls,
    clock: systemClock,
    ended: ended.signal,
  });
  try {
    const resolved = await requests.raise({
      request_kind: "question",
      approval_kind: "question",
      title: "go on after the restart?",
      options: OPTIONS,
      answer_ms: Number.POSITIVE_INFINITY,
    });
    const answer = resolved.answer;
    return typeof answer === "object" && answer !== null && "option_id" in answer
      ? String(answer.option_id)
      : resolved.outcome;
  } finally {
    ended.abort();
  }
};

export const driverRecovering = (_kit: DriverKit): Driver => ({
  id: "recovering",
  contract_version: 1,
  label: "Recovering",
  capabilities: {
    steer: false,
    resume: false,
    fork: false,
    structured_output: "prompted",
    usage: "none",
    presets: ["full-access"],
    reasoning: [],
    handover: "index",
    models: "free",
    placement: "local",
  },
  default_model: "m1",
  locate: () => "/bin/true",
  open: () => ({
    run: (_turn, io) =>
      new Promise((resolve) => {
        io.interrupted.addEventListener(
          "abort",
          () => resolve({ status: "interrupted", response: "" }),
          {
            once: true,
          },
        );
      }),
    recover: async (_turn, io) => ({ status: "success", response: await asked(io) }),
    close: () => Promise.resolve(),
  }),
});
