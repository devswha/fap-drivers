import { asText, isRecord } from "../disk/files.ts";
import { HcRpcError, hcRpc } from "./hc-rpc.ts";

export type HcOutput = {
  readonly exit_code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly hcDiagnostic?: "rpc" | "cli";
};

const execOutput = (reply: Record<string, unknown>): HcOutput => {
  const stdout = Buffer.from(asText(reply["stdout"]) ?? "", "base64").toString("utf8");
  const stderr = Buffer.from(asText(reply["stderr"]) ?? "", "base64").toString("utf8");
  const code = typeof reply["code"] === "number" ? reply["code"] : undefined;
  const signal = typeof reply["signal"] === "number" ? reply["signal"] : undefined;
  const exit_code =
    reply["timed_out"] === true ? 124 : (code ?? (signal === undefined ? 1 : 128 + signal));
  const cut =
    reply["truncated"] === true
      ? "[hc] output cut: kept the first 8 MB of stdout, 1 MB of stderr\n"
      : "";
  const after = typeof reply["ms"] === "number" ? ` after ${reply["ms"]} ms` : "";
  const timed = reply["timed_out"] === true ? `[hc] timed out${after}: ended\n` : "";
  return { exit_code, stdout, stderr: `${stderr}${cut}${timed}` };
};

/** `hc exec --json` keeps a started command's output inside the result, off hc's own stderr. */
export const hcCliExecOutput = (output: HcOutput): HcOutput => {
  if (output.exit_code !== 0) return { ...output, hcDiagnostic: "cli" };
  if (output.stderr !== "") return output;
  let reply: unknown;
  try {
    reply = JSON.parse(output.stdout);
  } catch (error) {
    if (error instanceof SyntaxError) return output;
    throw error;
  }
  if (
    !isRecord(reply) ||
    typeof reply["stdout"] !== "string" ||
    typeof reply["stderr"] !== "string" ||
    typeof reply["timed_out"] !== "boolean" ||
    typeof reply["truncated"] !== "boolean" ||
    typeof reply["ms"] !== "number"
  )
    return output;
  return execOutput(reply);
};

export type HcMachineExecParams = {
  readonly on: string;
  readonly argv: readonly string[];
  readonly input?: string;
  readonly timeout: number;
};

export type HcTerminalRunParams = {
  readonly name: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly on?: string;
  readonly rm?: boolean;
  readonly no_notify?: boolean;
  readonly no_parent?: boolean;
  readonly outlive_parent?: boolean;
  readonly wait?: boolean;
  readonly timeout?: number;
  readonly caller?: string;
};

export type HcReadResult = {
  readonly text: string;
  readonly complete: boolean;
  readonly how: string;
};

export const hcMachineList = async (
  socketPath: string,
  signal?: AbortSignal,
): Promise<{ readonly machines: readonly Record<string, unknown>[] }> => {
  const rosterReply = await hcRpc(
    socketPath,
    "machine.list",
    {},
    signal === undefined ? {} : { signal },
  );
  const machineRows = rosterReply["machines"];
  if (!Array.isArray(machineRows)) throw new Error("machine.list response lacks a machines array");
  return { machines: machineRows.filter(isRecord) };
};

export const hcMachineExec = async (
  socketPath: string,
  params: HcMachineExecParams,
  signal?: AbortSignal,
): Promise<HcOutput> => {
  const rpcParams: Record<string, unknown> = {
    on: params.on,
    argv: [...params.argv],
    timeout: params.timeout,
    ...(params.input === undefined
      ? {}
      : { input: Buffer.from(params.input, "utf8").toString("base64") }),
  };
  try {
    const execReply = await hcRpc(
      socketPath,
      "machine.exec",
      rpcParams,
      signal === undefined ? {} : { signal },
    );
    return execOutput(execReply);
  } catch (error) {
    if (error instanceof HcRpcError) {
      const exit_code = error.kind === "machine_unknown" || error.kind === "not_found" ? 4 : 1;
      const body = { ...(isRecord(error.data) ? error.data : {}), message: error.message };
      return {
        exit_code,
        stdout: "",
        stderr: `${JSON.stringify({ error: body })}\n`,
        ...(error.code === -32000 ? { hcDiagnostic: "rpc" } : {}),
      };
    }
    throw error;
  }
};

export const hcTerminalRun = (
  socketPath: string,
  params: HcTerminalRunParams,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> =>
  hcRpc(
    socketPath,
    "terminal.run",
    {
      name: params.name,
      ...(params.labels === undefined ? {} : { labels: params.labels }),
      argv: [...params.argv],
      ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
      ...(params.on === undefined ? {} : { on: params.on }),
      ...(params.rm === undefined ? {} : { rm: params.rm }),
      ...(params.no_notify === undefined ? {} : { no_notify: params.no_notify }),
      ...(params.no_parent === undefined ? {} : { no_parent: params.no_parent }),
      ...(params.outlive_parent === undefined ? {} : { outlive_parent: params.outlive_parent }),
      ...(params.wait === undefined ? {} : { wait: params.wait }),
      ...(params.timeout === undefined ? {} : { timeout: params.timeout }),
      ...(params.caller === undefined ? {} : { caller: params.caller }),
    },
    signal === undefined ? {} : { signal },
  );

export const hcTerminalGet = (
  socketPath: string,
  terminal: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> =>
  hcRpc(socketPath, "terminal.get", { terminal }, signal === undefined ? {} : { signal });

export const hcTerminalWait = (
  socketPath: string,
  terminal: string,
  timeout?: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> =>
  hcRpc(
    socketPath,
    "terminal.wait",
    { terminal, ...(timeout === undefined ? {} : { timeout }) },
    signal === undefined ? {} : { signal },
  );

export const hcTerminalRead = async (
  socketPath: string,
  terminal: string,
  lines?: number,
  signal?: AbortSignal,
): Promise<HcReadResult> => {
  const readReply = await hcRpc(
    socketPath,
    "terminal.read",
    { terminal, ...(lines === undefined ? {} : { lines }) },
    signal === undefined ? {} : { signal },
  );
  return {
    text: asText(readReply["text"]) ?? "",
    complete: readReply["complete"] === true,
    how: asText(readReply["how"]) ?? "screen",
  };
};

export const hcTerminalSend = (
  socketPath: string,
  terminal: string,
  text: string,
  opts: { readonly wait?: boolean; readonly timeout?: number; readonly caller?: string } = {},
  signal?: AbortSignal,
): Promise<Record<string, unknown>> =>
  hcRpc(
    socketPath,
    "terminal.send",
    {
      terminal,
      text,
      ...(opts.wait === undefined ? {} : { wait: opts.wait }),
      ...(opts.timeout === undefined ? {} : { timeout: opts.timeout }),
      ...(opts.caller === undefined ? {} : { caller: opts.caller }),
    },
    signal === undefined ? {} : { signal },
  );

export const hcTerminalInterrupt = (
  socketPath: string,
  terminal: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> =>
  hcRpc(socketPath, "terminal.interrupt", { terminal }, signal === undefined ? {} : { signal });

export const hcTerminalKill = (
  socketPath: string,
  terminal: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> =>
  hcRpc(socketPath, "terminal.kill", { terminal }, signal === undefined ? {} : { signal });

export const hcTerminalRm = (
  socketPath: string,
  terminal: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> =>
  hcRpc(socketPath, "terminal.rm", { terminal }, signal === undefined ? {} : { signal });
