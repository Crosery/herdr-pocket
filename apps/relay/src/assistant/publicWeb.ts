/** Public web transport shared by web search, connectors and plugin execution. */
import dns from "node:dns/promises";
import net from "node:net";

// Preserve the shipped per-hop deadline for search and webhook callers; a caller can
// supply a shorter remaining budget, never extend the transport limit across a hop.
export const PUBLIC_WEB_HOP_TIMEOUT_MS = 10_000;
export const MAX_OUTPUT_CHARS = 8000;
const PRIVATE_HOST_SUFFIXES = [".local", ".internal", ".localhost", ".arpa", ".home.arpa"];

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let val = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    val = ((val << 8) | n) >>> 0;
  }
  return val;
}

function isBlockedIpv4Int(n: number): boolean {
  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && ((n >>> 8) & 0xff) === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function parseIpv6Hextets(raw: string): number[] | null {
  let addr = raw;
  if (addr.includes(".")) {
    const lastColon = addr.lastIndexOf(":");
    if (lastColon < 0) return null;
    const v4 = ipv4ToInt(addr.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = halves[0]!.split(":");
    if (groups.length !== 8) return null;
  }
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] || "";
  if (!ip) return true;

  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    if (n === null) return true;
    return isBlockedIpv4Int(n);
  }

  if (net.isIPv6(ip)) {
    const h = parseIpv6Hextets(ip);
    if (!h) return true;
    const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
    // Unspecified (::/128), loopback (::1/128), and deprecated IPv4-compatible IPv6 (::/96)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
    // IPv4-mapped IPv6 (::ffff:0:0/96)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
      return isBlockedIpv4Int(((h6 << 16) | h7) >>> 0);
    }
    // IPv4-translated IPv6 (::ffff:0:0:0/96)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
      return isBlockedIpv4Int(((h6 << 16) | h7) >>> 0);
    }
    // NAT64 well-known prefix (64:ff9b::/96) & local-use (64:ff9b:1::/48)
    if (h0 === 0x0064 && h1 === 0xff9b) {
      if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
        return isBlockedIpv4Int(((h6 << 16) | h7) >>> 0);
      }
      if (h2 === 0x0001) return true;
    }
    // Discard-only (100::/64)
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
    // 6to4 (2002::/16) carrying embedded IPv4
    if (h0 === 0x2002 && isBlockedIpv4Int(((h1 << 16) | h2) >>> 0)) return true;
    // Teredo (2001:0000::/32) carrying obfuscated IPv4
    if (h0 === 0x2001 && h1 === 0 && isBlockedIpv4Int((((h6 ^ 0xffff) << 16) | (h7 ^ 0xffff)) >>> 0)) return true;
    if ((h0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((h0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((h0 & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
    if ((h0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }

  return true;
}

export type LookupFn = (host: string) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: LookupFn = (host) => dns.lookup(host, { all: true });

export async function assertPublicHttpUrl(rawUrl: string, lookup: LookupFn = defaultLookup): Promise<URL> {
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    throw new Error("网址格式无效，需要以 http:// 或 https:// 开头");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("只支持 http 或 https 公开网址");
  }
  if (u.username || u.password) {
    throw new Error("不支持携带账号密码的网址");
  }
  const host = u.hostname.trim().toLowerCase().replace(/\.+$/, "").replace(/^\[|\]$/g, "");
  if (!host) throw new Error("缺少域名或主机名");
  if (host === "localhost" || PRIVATE_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new Error(`出于安全限制，不允许访问内网或本机地址（${host}）`);
  }
  if (net.isIP(host)) {
    if (isBlockedIp(host)) {
      throw new Error(`出于安全限制，不允许访问内网或保留 IP（${host}）`);
    }
    return u;
  }
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(host);
  } catch {
    throw new Error(`无法解析域名：${host}`);
  }
  if (!records.length) throw new Error(`域名没有返回有效地址：${host}`);
  for (const r of records) {
    if (isBlockedIp(r.address)) {
      throw new Error(`出于安全限制，目标域名解析到了内网或保留地址（${host} -> ${r.address}）`);
    }
  }
  return u;
}

export async function safeFetchPublic(
  rawUrl: string,
  init: {
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    lookup?: LookupFn;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<{ finalUrl: string; status: number; contentType: string; text: string }> {
  const fetchFn = init.fetchImpl ?? fetch;
  init.signal?.throwIfAborted();
  let current = await assertPublicHttpUrl(rawUrl, init.lookup);
  for (let hop = 0; hop <= 3; hop += 1) {
    init.signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(PUBLIC_WEB_HOP_TIMEOUT_MS);
    const res = await fetchFn(current.toString(), {
      method: init.method ?? "GET",
      headers: init.headers,
      body: init.body,
      redirect: "manual",
      signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc || hop === 3) {
        throw new Error(`网页重定向次数过多或缺少目标地址（HTTP ${res.status}）`);
      }
      const nextUrl = new URL(loc, current).toString();
      current = await assertPublicHttpUrl(nextUrl, init.lookup);
      continue;
    }
    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`请求失败（HTTP ${res.status}）：${text.slice(0, 160)}`);
    }
    return { finalUrl: current.toString(), status: res.status, contentType, text };
  }
  throw new Error("请求未完成");
}

export function htmlToPlainText(raw: string, contentType: string): string {
  const body = /html|xhtml/i.test(contentType)
    ? raw
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
        .replace(/<\/(p|div|li|tr|h[1-6]|section|article|br)\b[^>]*>/gi, "\n")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
    : raw;
  return body
    .replace(/\r/g, "")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_OUTPUT_CHARS);
}
