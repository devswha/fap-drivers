import { createServer, type Server, type Socket } from "node:net";
import { HcRpcError } from "../../src/core/fleet/hc-rpc.ts";
import { isRecord } from "../../src/core/disk/files.ts";

export const disconnect = Symbol("close without replying");

type RpcHandler = (method: string, params: Record<string, unknown>) => unknown;

export const listenRpc = async (socketPath: string, handler: RpcHandler): Promise<Server> => {
  const server = createServer((conn: Socket) => {
    let buffer = "";
    conn.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.trim() !== "") {
          const parsed: unknown = JSON.parse(line);
          if (isRecord(parsed)) {
            const id = parsed["id"];
            const method = typeof parsed["method"] === "string" ? parsed["method"] : "";
            const params = isRecord(parsed["params"]) ? parsed["params"] : {};
            (async () => handler(method, params))()
              .then((result) => {
                if (result === disconnect) {
                  conn.end();
                  return;
                }
                conn.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
              })
              .catch((error: unknown) => {
                const payload =
                  error instanceof HcRpcError
                    ? { code: error.code, message: error.message, data: error.data }
                    : {
                        code: -32000,
                        message: error instanceof Error ? error.message : String(error),
                      };
                conn.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: payload })}\n`);
              });
          }
        }
        nl = buffer.indexOf("\n");
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
};
