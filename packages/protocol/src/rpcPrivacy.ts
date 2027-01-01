import type { RpcError, RpcErrorCode } from "./rpcErrors.ts";

// A paste, assisted task or private message may contain arbitrary user content.
// Never build a diagnostic payload from its args, result, or an upstream error.
const PRIVATE_METHODS = [
  "acp.prompt",
  "host.migrateServer",
  "workspace.projectHandoff", "workspace.projectStatus", "workspace.discoverImportable", "workspace.importSpaces", "workspace.undoImport", "terminal.closeIfIdle",
  "agent.peerMessage", "agent.operatorMessage", "cu.act", "cu.status", "actionChain.run", "actionChain.probe",
] as const;
export type PrivateMethod = typeof PRIVATE_METHODS[number];
const PRIVATE_RPC = new Set<string>(PRIVATE_METHODS);

export function privateRpcPayload(method: string): boolean {
  return PRIVATE_RPC.has(method);
}

// Treat a peer's error code as data: arbitrary strings can also echo a credential.
const KNOWN_CODES = new Set<RpcErrorCode>([
  "bad_request", "unauthorized", "forbidden", "not_found", "offline", "timeout", "unsupported", "conflict", "internal",
]);

/** Preserve actionable errors for the caller, but never pass a transient key back over the wire. */
export function safePrivateRpcError(method: string, params: unknown, error: RpcError): RpcError;
export function safePrivateRpcError(method: string, params: unknown, error?: RpcError): RpcError | undefined;
export function safePrivateRpcError(method: string, params: unknown, error?: RpcError): RpcError | undefined {
  if (!error || !privateRpcPayload(method)) return error;
  const code = KNOWN_CODES.has(error.code) ? error.code : "internal";
  const args = params as Record<string, unknown> | null;
  const raw =
    method === "actionChain.run"
      ? args?._apiKey
      : method === "actionChain.probe"
        ? args?.apiKey
        : method === "host.migrateServer"
          ? args?.pairCode
          : undefined;
  if (typeof raw === "string" && raw.trim()) {
    const key = raw.trim();
    try {
      if (error.message.includes(key) || error.message.includes(encodeURIComponent(key))) {
        return { code, message: method === "host.migrateServer" ? "服务器迁移失败，敏感配对码已隐藏" : "行动链请求失败，敏感错误内容已隐藏" };
      }
    } catch {
      return { code, message: method === "host.migrateServer" ? "服务器迁移参数格式无效" : "行动链凭据格式无效" };
    }
  }
  return { code, message: error.message };
}
