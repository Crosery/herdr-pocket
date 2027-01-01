/**
 * SSRF-Safe Pinned Federation HTTP/HTTPS Transport (Shift Left Layer 1).
 *
 * Eliminates DNS Rebinding TOCTOU structurally:
 * - Accepts ONLY pre-validated `pinnedAddresses` resolved during the single SSRF check.
 * - Injects a custom `lookup` callback into `http.request` / `https.request` that NEVER
 *   triggers a second OS DNS query and refuses any hostname mismatch.
 * - Preserves original `Host` header, TLS SNI (`servername`), and strict certificate
 *   hostname validation (`rejectUnauthorized: true`).
 * - Disables HTTP redirects (`3xx` fails closed immediately).
 * - Enforces bounded response size and full-lifecycle `AbortSignal` teardown across
 *   connection, headers, and response body streaming so slow-drip responses cannot hang.
 */
import http, { type IncomingMessage, type RequestOptions } from "node:http";
import https, { type RequestOptions as HttpsRequestOptions } from "node:https";
import net from "node:net";
import type { LookupFn } from "./assistant/plugins.ts";
import { TeaHttpError } from "./teaHttpError.ts";

export interface PinnedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export interface PinnedFederationRequestOptions {
  readonly url: URL;
  readonly pinnedAddresses: readonly PinnedAddress[];
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly maxResponseBytes: number;
  readonly signal?: AbortSignal;
  /** Optional test seam overriding Node's http/https request factories. */
  readonly requestImpl?: (
    protocol: "http:" | "https:",
    options: RequestOptions & HttpsRequestOptions,
    onResponse: (res: IncomingMessage) => void,
  ) => http.ClientRequest;
}

export interface PinnedFederationResponse {
  readonly status: number;
  readonly text: string;
}

const UNREACHABLE_MSG = "无法连接到对方中继服务器，请确认对方中继在线且可公网访问";
const TOO_LARGE_MSG = "对方中继返回内容超出大小限制";
const REDIRECT_STATUS_MIN = 300;
const REDIRECT_STATUS_MAX = 399;

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, "").replace(/^\[|\]$/g, "");
}

/**
 * Creates a Node `net.connect` lookup callback strictly pinned to pre-validated IP(s).
 * Supports both single-address callbacks and Node 20+/24 Happy Eyeballs `{ all: true }`.
 */
export function createPinnedLookup(
  expectedHostname: string,
  pinnedAddresses: readonly PinnedAddress[],
): NonNullable<RequestOptions["lookup"]> {
  const normalizedExpected = normalizeHostname(expectedHostname);
  const frozen: PinnedAddress[] = pinnedAddresses.map((entry) => ({
    address: entry.address,
    family: entry.family,
  }));

  return ((hostname: string, options: unknown, callback?: unknown) => {
    const cb = (typeof options === "function" ? options : callback) as (
      err: NodeJS.ErrnoException | null,
      address?: string | PinnedAddress[],
      family?: number,
    ) => void;
    const opts =
      typeof options === "object" && options !== null
        ? (options as { all?: boolean; family?: number })
        : {};

    if (normalizeHostname(String(hostname)) !== normalizedExpected) {
      cb(new Error(`Pinned federation lookup refused unexpected hostname: ${hostname}`));
      return;
    }
    if (frozen.length === 0) {
      cb(new Error("Pinned federation lookup has zero validated IP addresses"));
      return;
    }

    const reqFamily = opts.family === 4 || opts.family === 6 ? opts.family : 0;
    const candidates = reqFamily ? frozen.filter((item) => item.family === reqFamily) : frozen;
    if (candidates.length === 0) {
      const err = Object.assign(
        new Error(`Pinned federation lookup has no IPv${reqFamily} address for ${hostname}`),
        { code: "ENOTFOUND" },
      ) as NodeJS.ErrnoException;
      cb(err);
      return;
    }

    if (opts.all) {
      cb(
        null,
        candidates.map((item) => ({ address: item.address, family: item.family })),
      );
      return;
    }
    const first = candidates[0]!;
    cb(null, first.address, first.family);
  }) as NonNullable<RequestOptions["lookup"]>;
}

/**
 * Executes a single outbound federation HTTP(S) request pinned to validated IP addresses.
 * Rejects redirects (3xx), enforces `maxResponseBytes`, and honors `signal` end-to-end.
 */
export function pinnedFederationRequest(
  opts: PinnedFederationRequestOptions,
): Promise<PinnedFederationResponse> {
  const protocol = opts.url.protocol;
  if (protocol !== "http:" && protocol !== "https:") {
    return Promise.reject(new TeaHttpError(400, "invalid_relay_url", "中继地址仅支持 HTTPS 协议"));
  }
  if (opts.pinnedAddresses.length === 0) {
    return Promise.reject(new TeaHttpError(502, "federation_dns_failed", "对方中继域名未返回有效网络地址"));
  }
  if (opts.signal?.aborted) {
    return Promise.reject(new TeaHttpError(502, "federation_unreachable", UNREACHABLE_MSG));
  }

  const host = normalizeHostname(opts.url.hostname);
  const port = opts.url.port ? Number(opts.url.port) : protocol === "https:" ? 443 : 80;
  const pathWithQuery = `${opts.url.pathname || "/"}${opts.url.search}`;
  const bodyBuf = opts.body !== undefined ? Buffer.from(opts.body, "utf8") : null;
  const headers: Record<string, string> = { ...opts.headers };
  if (bodyBuf !== null) {
    headers["content-length"] = String(bodyBuf.byteLength);
  }

  const reqOptions: RequestOptions & HttpsRequestOptions = {
    protocol,
    hostname: host,
    port,
    method: opts.method,
    path: pathWithQuery,
    headers,
    agent: false,
    lookup: createPinnedLookup(host, opts.pinnedAddresses),
    ...(protocol === "https:"
      ? {
          rejectUnauthorized: true,
          ...(net.isIP(host) === 0 ? { servername: host } : {}),
        }
      : {}),
  };

  return new Promise<PinnedFederationResponse>((resolve, reject) => {
    let settled = false;
    let activeRes: IncomingMessage | null = null;
    let req: http.ClientRequest | null = null;

    const cleanup = () => {
      if (opts.signal) {
        opts.signal.removeEventListener("abort", onAbort);
      }
    };

    const fail = (err: TeaHttpError) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (activeRes && !activeRes.destroyed) {
        activeRes.destroy();
      }
      if (req && !req.destroyed) {
        req.destroy();
      }
      reject(err);
    };

    const succeed = (resp: PinnedFederationResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(resp);
    };

    const onAbort = () => {
      fail(new TeaHttpError(502, "federation_unreachable", UNREACHABLE_MSG));
    };

    if (opts.signal) {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const onResponse = (res: IncomingMessage) => {
      activeRes = res;
      if (settled) {
        res.destroy();
        return;
      }

      const status = typeof res.statusCode === "number" ? res.statusCode : 502;
      if (status >= REDIRECT_STATUS_MIN && status <= REDIRECT_STATUS_MAX) {
        res.resume();
        fail(new TeaHttpError(502, "federation_unreachable", UNREACHABLE_MSG));
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        totalBytes += buf.byteLength;
        if (totalBytes > opts.maxResponseBytes) {
          fail(new TeaHttpError(502, "federation_response_too_large", TOO_LARGE_MSG));
          return;
        }
        chunks.push(buf);
      });

      res.on("error", () => {
        fail(new TeaHttpError(502, "federation_unreachable", UNREACHABLE_MSG));
      });

      res.on("aborted", () => {
        fail(new TeaHttpError(502, "federation_unreachable", UNREACHABLE_MSG));
      });

      res.on("end", () => {
        if (settled) return;
        if (!res.complete) {
          fail(new TeaHttpError(502, "federation_unreachable", UNREACHABLE_MSG));
          return;
        }
        succeed({ status, text: Buffer.concat(chunks).toString("utf8") });
      });

      res.on("close", () => {
        if (!settled) {
          fail(new TeaHttpError(502, "federation_unreachable", UNREACHABLE_MSG));
        }
      });
    };

    try {
      if (opts.requestImpl) {
        req = opts.requestImpl(protocol, reqOptions, onResponse);
      } else {
        req =
          protocol === "https:"
            ? https.request(reqOptions, onResponse)
            : http.request(reqOptions, onResponse);
      }
    } catch {
      fail(new TeaHttpError(502, "federation_unreachable", UNREACHABLE_MSG));
      return;
    }

    req.on("error", () => {
      fail(new TeaHttpError(502, "federation_unreachable", UNREACHABLE_MSG));
    });

    if (bodyBuf !== null) {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}

/**
 * Resolves and SSRF-validates target host addresses once, returning pinned IP records.
 */
export async function resolvePinnedFederationAddresses(opts: {
  host: string;
  loopback: boolean;
  allowLoopback: boolean;
  lookup: LookupFn;
  hasCustomLookup: boolean;
  isBlockedIp: (ip: string) => boolean;
  isLoopbackIp: (ip: string) => boolean;
  invalidMsg: string;
  dnsFailedMsg: string;
  emptyDnsMsg: string;
}): Promise<PinnedAddress[]> {
  const ipFamily = net.isIP(opts.host);
  if (ipFamily === 4 || ipFamily === 6) {
    if (opts.isBlockedIp(opts.host) && !(opts.allowLoopback && opts.isLoopbackIp(opts.host))) {
      throw new TeaHttpError(400, "private_relay_unreachable", opts.invalidMsg);
    }
    return [{ address: opts.host, family: ipFamily }];
  }
  let records: Array<{ address: string; family: number }> | null = null;
  try {
    records = await opts.lookup(opts.host);
  } catch {
    if (opts.allowLoopback && opts.loopback && !opts.hasCustomLookup) {
      records = [{ address: "127.0.0.1", family: 4 }];
    } else {
      throw new TeaHttpError(502, "federation_dns_failed", opts.dnsFailedMsg);
    }
  }
  if (!records || records.length === 0) {
    throw new TeaHttpError(502, "federation_dns_failed", opts.emptyDnsMsg);
  }
  const pinned: PinnedAddress[] = [];
  for (const r of records) {
    if (opts.isBlockedIp(r.address) && !(opts.allowLoopback && opts.isLoopbackIp(r.address))) {
      throw new TeaHttpError(400, "private_relay_unreachable", opts.invalidMsg);
    }
    const fam = net.isIP(r.address);
    if (fam === 4 || fam === 6) {
      pinned.push({ address: r.address, family: fam });
    }
  }
  if (pinned.length === 0) {
    throw new TeaHttpError(502, "federation_dns_failed", opts.emptyDnsMsg);
  }
  return pinned;
}

/**
 * Reads a Fetch API `Response` body with a hard byte cap while honoring `signal` abort mid-stream.
 */
export async function readBoundedFetchResponseText(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    throw new TeaHttpError(502, "federation_unreachable", UNREACHABLE_MSG);
  }
  if (!res.body) {
    const txt = await res.text();
    if (Buffer.byteLength(txt, "utf8") > maxBytes) {
      throw new TeaHttpError(502, "federation_response_too_large", TOO_LARGE_MSG);
    }
    return txt;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          reject(new TeaHttpError(502, "federation_unreachable", UNREACHABLE_MSG));
          void reader.cancel().catch(() => {});
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      })
    : null;
  try {
    for (;;) {
      const { done, value } = await (abortPromise
        ? Promise.race([reader.read(), abortPromise])
        : reader.read());
      if (signal?.aborted) {
        throw new TeaHttpError(502, "federation_unreachable", UNREACHABLE_MSG);
      }
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new TeaHttpError(502, "federation_response_too_large", TOO_LARGE_MSG);
      }
      chunks.push(value);
    }
    if (signal?.aborted) {
      throw new TeaHttpError(502, "federation_unreachable", UNREACHABLE_MSG);
    }
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Reusable typed client wrapper for SSRF-pinned cross-Relay federation requests.
 */
export class PinnedFederationClient {
  private readonly requestImpl?: PinnedFederationRequestOptions["requestImpl"];

  constructor(opts?: { requestImpl?: PinnedFederationRequestOptions["requestImpl"] }) {
    this.requestImpl = opts?.requestImpl;
  }

  request(
    opts: Omit<PinnedFederationRequestOptions, "requestImpl">,
  ): Promise<PinnedFederationResponse> {
    return pinnedFederationRequest({
      ...opts,
      ...(this.requestImpl ? { requestImpl: this.requestImpl } : {}),
    });
  }
}
