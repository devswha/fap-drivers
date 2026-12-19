import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../core/disk/files.ts";
import { acpBench, calls, onV2, paramsOf, prompting, resumable } from "./acp-kit.ts";
import { expectOk, judge, probe, required, startThread, type Check, type Kit } from "./clause.ts";

// A05-PROMPT: the blocks a turn sends go in ACP's names, gated by what the agent's prompt
// capabilities grant at the runner's own initialize, and each stop reason maps to a status.

const lapsedGrant = async (kit: Kit) => {
  const image = { type: "image", data: "aGk=", mime_type: "image/png" } as const;
  const marker = join(tmpdir(), `acp-drop-image-${Bun.randomUUIDv7()}`);
  try {
    const dropped = acpBench(kit, "dropped", {
      caps: prompting(kit, { image: onV2(kit) ? {} : true }),
      drop_image: marker,
    });
    const thread = await startThread(kit, dropped, {});
    expectOk(
      await dropped.client.thread_send({ thread, content: [image] }),
      "send to a lapsed grant",
    );
    const turn = required(await dropped.result(thread, "t0001"), "the turn after the grant lapsed");
    return { turn, sent: calls(dropped.facts(), "session/prompt").length };
  } finally {
    rmSync(marker, { force: true });
  }
};

export const prompt: Check = async (kit) => {
  const bench = acpBench(kit, "prompt", {
    caps: prompting(kit, { image: onV2(kit) ? {} : true }),
  });
  const thread = await startThread(kit, bench, {});
  const image = { type: "image", data: "aGk=", mime_type: "image/png" };
  expectOk(
    await bench.client.thread_send({
      thread,
      content: [{ type: "text", text: probe("look") }, image],
    }),
    "send with an image",
  );
  const turn = required(await bench.result(thread, "t0001"), "the turn");
  const blocks = paramsOf(calls(bench.facts(), "session/prompt").at(-1))["prompt"];
  const sentImage = Array.isArray(blocks)
    ? blocks.find((block) => isRecord(block) && block["type"] === "image")
    : undefined;
  const plain = acpBench(kit, "plain", { caps: resumable(kit) });
  const other = await startThread(kit, plain, {});
  const refused = await plain.client.thread_send({ thread: other, content: [image] });
  // The thread was made when the agent granted images; its runner's own initialize no longer does.
  const lapsed = await lapsedGrant(kit);
  // An extension block goes as written on v2, from a create and from a send; v1 has no such block.
  const widget = { type: "_x_widget", some_key: { inner_key: 1 } };
  const extended = acpBench(kit, "extended", { caps: resumable(kit) });
  const carried = onV2(kit)
    ? await (async () => {
        const made = await startThread(kit, extended, {
          content: [{ type: "text", text: probe("widget") }, widget],
        });
        required(await extended.result(made, "t0001"), "the turn with an extension block");
        expectOk(await extended.client.thread_send({ thread: made, content: [widget] }), "send");
        required(await extended.result(made, "t0002"), "the second turn");
        return calls(extended.facts(), "session/prompt").filter((frame) => {
          const sent = paramsOf(frame)["prompt"];
          return (
            Array.isArray(sent) && sent.some((b) => JSON.stringify(b) === JSON.stringify(widget))
          );
        }).length;
      })()
    : undefined;
  const v1Extension = onV2(kit)
    ? undefined
    : await extended.client.thread_send({
        thread: await startThread(kit, extended, {}),
        content: [widget],
      });
  // Every stop reason but end_turn and cancelled ends the turn error, the reason kept.
  const stops: string[] = [];
  for (const stop of ["refusal", "max_tokens", "max_turn_requests"]) {
    const stopped = acpBench(kit, stop, { caps: resumable(kit), stop });
    const third = await startThread(kit, stopped, { prompt: probe(stop) });
    const ended = required(await stopped.result(third, "t0001"), `the ${stop} turn`);
    if (ended.status !== "error" || ended.harness_status !== stop)
      stops.push(`${stop}: ${ended.status}`);
  }
  return judge(
    [
      [turn.status === "success", `the turn with an image ended ${turn.status}`],
      [
        isRecord(sentImage) && sentImage["mimeType"] === "image/png",
        "the image went without ACP's names",
      ],
      [
        refused.kind === "error" && refused.error.code === "unsupported",
        "an image to an agent without image was not refused",
      ],
      [
        carried === undefined || carried === 2,
        `an extension block reached the agent as written in ${String(carried)} of 2 prompts`,
      ],
      [
        v1Extension === undefined ||
          (v1Extension.kind === "error" && v1Extension.error.code === "unsupported"),
        "an extension block to a v1 agent was not refused",
      ],
      [stops.length === 0, `stop reasons ended wrong: ${stops.join(", ")}`],
      [
        lapsed.turn.status === "error" &&
          lapsed.turn.error_kind === "unsupported" &&
          lapsed.sent === 0,
        `a block the runner's agent no longer grants ended ${lapsed.turn.status} (${String(lapsed.turn.error_kind)}), ${lapsed.sent} prompts sent`,
      ],
    ],
    "blocks go in ACP's names, gated by the agent's prompt capabilities; a stop reason maps to a status",
  );
};
