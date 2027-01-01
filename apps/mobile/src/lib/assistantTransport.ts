import { loadToken } from "./auth";
import { useSettings } from "./store";

export const ASSISTANT_API_TIMEOUT_MS = 15_000;

export async function assistantRequest<T>(
  path: string,
  init: { method?: string; body?: unknown; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
  const { server, deviceId } = useSettings.getState();
  if (!server) throw new Error("还没连上服务器");
  const token = await loadToken();
  if (server !== useSettings.getState().server || deviceId !== useSettings.getState().deviceId) throw new Error("连接已切换");
  const abort = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => abort.abort();
  if (init.signal) {
    if (init.signal.aborted) abort.abort();
    else init.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, init.timeoutMs ?? ASSISTANT_API_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${server}${path}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      signal: abort.signal,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
  } catch (err) {
    if (abort.signal.aborted && !timedOut) throw err;
    throw new Error("连不上服务器，检查一下网络");
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", onExternalAbort);
  }
  const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & T;
  if (!res.ok) throw new Error(body.error?.message ?? (res.status === 404 ? "服务器还没有助理功能，需要先更新服务器" : `出错了（${res.status}）`));
  return body;
}

/** What the person sees when their change crossed another phone's. */
export const CONFLICT_TEXT = "另一台手机刚改过，已刷新，再改一次";
const OLD_RELAY = "服务器还不支持在手机上改这些，更新服务器后就能用";

/** A refused request, with the relay's message and its HTTP status (0: never reached it). */
export class ConfigRequestError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const hasChinese = (s: string) => /[㐀-鿿]/.test(s);

/** The relay's own words when it gave some; a plain sentence for the ones it leaves in English. */
function plainMessage(status: number, message: string | undefined): string {
  if (message && hasChinese(message)) return message;
  if (status === 404) return OLD_RELAY;
  if (status === 409) return CONFLICT_TEXT;
  if (status === 401) return "这台手机的授权失效了，重新配对后再试";
  if (status === 403) return "这台手机不能改这个";
  if (status === 413) return "内容太长了，删掉一些再存";
  if (status >= 500) return `服务器出错了（${status}），过一会儿再试`;
  return `服务器没接受这个改动（${status}）`;
}

export async function assistantConfigRequest<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const server = useSettings.getState().server;
  if (!server) throw new ConfigRequestError("还没连上服务器", 0);
  const token = await loadToken();
  const timeoutMs = init.timeoutMs ?? ASSISTANT_API_TIMEOUT_MS;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${server}${path}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      signal: abort.signal,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
  } catch {
    throw new ConfigRequestError(abort.signal.aborted ? `等了 ${Math.round(timeoutMs / 1000)} 秒，服务器没有回话` : "连不上服务器，检查一下网络", 0);
  } finally {
    clearTimeout(timer);
  }
  const body = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } } & T;
  if (!res.ok) throw new ConfigRequestError(plainMessage(res.status, body.error?.message), res.status, body.error?.code);
  return body;
}
