export type RpcErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "offline"
  | "timeout"
  | "unsupported"
  /** The thing changed since the caller last read it (e.g. another phone saved settings first). */
  | "conflict"
  | "internal";

export interface RpcError {
  code: RpcErrorCode;
  message: string;
}
