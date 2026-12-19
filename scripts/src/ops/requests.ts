import { answerRequest } from "../core/requests/request-answer.ts";
import { refuseRequests } from "../device/tools-route.ts";
import { operation } from "./define.ts";
import { inputs } from "./fields.ts";

export function requestOps() {
  const request_answer = operation(
    {
      name: "request_answer",
      description: "Answer a request a thread's harness is waiting on.",
      input: inputs.request_answer,
      access: "operate",
      retry: "write",
      mutation: "answer",
      carries: "neither",
      internal: false,
    },
    ({ settings, name, bound, runtime }, parse, input) =>
      runtime.routesFor(settings, name, bound)(
        parse,
        (p, place) => answerRequest(place, p),
        (r, p) =>
          runtime.forward(settings, r, "request_answer", p, (a) =>
            runtime.decodeAs("answered", r.device, a),
          ),
        (r) => refuseRequests(r),
        undefined,
        input,
      ),
  );
  return { request_answer };
}
