/** Shorter tokens also occur as JSON field names and file signatures. */
export const MIN_REDACT_SECRET_LEN = 4;

export interface AssistantPluginFetchInit {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** For operations whose credential or body must never follow a redirection. */
  redirect?: "error";
  timeoutMs?: number;
}

export interface AssistantPluginFetchResponse {
  ok: boolean;
  status: number;
  finalUrl: string;
  contentType: string;
  headers: Record<string, string>;
  text: () => Promise<string>;
  json: <T = unknown>() => Promise<T>;
  bytes: () => Promise<Uint8Array>;
}
