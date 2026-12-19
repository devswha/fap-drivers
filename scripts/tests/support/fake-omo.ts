#!/usr/bin/env bun
import { writeSync } from "node:fs";
import { KIT_ENV } from "../../src/conformance/protocol.ts";
import { isRecord, type Json } from "../../src/core/disk/files.ts";
import { fixture, holdRead, type Reply } from "./fake-relay-wire.ts";
import { relayWorld } from "./fake-relay-world.ts";

// A stand-in for `omo` at the process boundary, answering `remote open|send|sessions|model|
// interrupt|close|devices` and `thread read` from the relay world (fake-relay-world.ts), whose
// switches it takes from its own environment. Every invocation is recorded as a `call` fact.

const args = process.argv.slice(2);
if (process.env[KIT_ENV.record] === undefined) {
  process.stderr.write(`${KIT_ENV.record} is not set\n`);
  process.exit(2);
}
const world = relayWorld(process.env);

const print = ({ code, json }: Reply): never => {
  // Written synchronously: an exit right after a buffered write can drop the answer.
  writeSync(1, `${JSON.stringify(json, null, 2)}\n`);
  process.exit(code);
};

const flag = (name: string): string => {
  const at = args.indexOf(name);
  return at === -1 ? "" : (args[at + 1] ?? "");
};

const rowsOf = (name: string): Json[] => {
  const rows = fixture(name)["rows"];
  return Array.isArray(rows) ? rows.filter(isRecord) : [];
};

const sessions = async (device: string): Promise<never> => {
  const rows = (await world.sessions(device)).map(({ thread, device: listed, running }) => {
    const [row] = rowsOf(running ? "sessions-running" : "sessions-idle");
    return { ...row, durable_id: thread, device: listed };
  });
  const [, other] = rowsOf("sessions-idle");
  return print({
    code: 0,
    json: { ...fixture("sessions-idle"), rows: [...rows, ...(other === undefined ? [] : [other])] },
  });
};

world.call(args);
const [group, verb, target = "", text = ""] = args;
const command = `${group} ${verb}`;
// FAKE_RELAY_HOLD_READ holds every `thread read`, the device read path's own (relay-call.ts);
// the driver reads through the SDK fake, where only a finish query is held.
if (command === "thread read") await holdRead(process.env);
const SCOPED = ["remote send", "remote interrupt", "remote close", "remote model", "thread read"];
const scoped = SCOPED.includes(command) ? world.sessionOf(target) : target;
if (typeof scoped !== "string") print(scoped);
const session = typeof scoped === "string" ? scoped : "";
if (command === "remote devices") print({ code: 0, json: world.devices() });
if (command === "remote open") print(world.open(target, flag("--project")));
if (command === "remote send")
  print(await world.send(session, text, args.includes("--steer"), args));
if (command === "remote sessions") await sessions(flag("--device"));
if (command === "remote interrupt") print(world.interrupt(session));
if (command === "remote close") print(world.close(session));
if (command === "remote model") print(world.model());
if (command === "thread read") print(await world.read(session));
process.stderr.write(`fake omo: unknown command ${args.join(" ")}\n`);
process.exit(2);
