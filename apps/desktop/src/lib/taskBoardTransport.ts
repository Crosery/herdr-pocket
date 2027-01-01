import type { RpcParams, RpcResult } from "@herdr-pocket/protocol";

/** The board is also used offline and for preview fixtures. Only the relay
 * session can supply credentials; do not retain them in the local replica. */
interface TaskBoardTransport {
  getActiveToken(server: string | null): string | null;
  restRequest<T>(server: string, path: string, init: { token: string; method?: string; body?: string }): Promise<T>;
  rpcCall(
    host: string, method: "agent.operatorMessage", params: RpcParams<"agent.operatorMessage">, timeoutMs: number,
  ): Promise<RpcResult<"agent.operatorMessage">>;
}

let attached: TaskBoardTransport | undefined;
export function attachTaskBoardTransport(transport: TaskBoardTransport): void {
  attached = transport;
}

export function getActiveToken(server: string | null): string | null {
  return attached?.getActiveToken(server) ?? null;
}

export function taskBoardTransport(): TaskBoardTransport {
  if (!attached) throw new Error("还没连上服务器");
  return attached;
}
