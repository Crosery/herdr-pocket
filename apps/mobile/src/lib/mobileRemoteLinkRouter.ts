import type { Agent, PortalFileTicket, PortalItem, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import {
  buildMobileDirectStreamUrl, collectMobileDirectCandidateAddrs,
  type MobileDirectEndpoint, type ResolvedMobileMediaStream,
} from "./videoAttachments.ts";

type Source = Pick<Agent, "deviceId" | "key">;
type RemoteLink = { kind: "other" } | { kind: "invalid" } | { kind: "browser"; url: string };
const unsafe = /[\u0000-\u001f\u007f\\\s]/;
const localHost = /^(?:localhost\.?|(?:\d{1,3}\.){3}\d{1,3}|\[[\da-f:.]+\])(?=[:/?#]|$)/i;
const intranet = /^(?:[a-z\d-]+\.)+(?:local|lan|internal):\d/i;
const invalid = { kind: "invalid" } as const;

/** Classify before file:line parsing. Only explicit web addresses (or unambiguous
 * host shortcuts) belong to the source browser. Never reserialize the path/query. */
export function resolveMobileRemoteLink(raw: string): RemoteLink {
  const input = raw.trim();
  let url: string;
  if (/^https?:/i.test(input)) url = input;
  else if (/^:\d/.test(input)) url = "http://127.0.0.1" + input;
  else if (localHost.test(input) || intranet.test(input)) url = "http://" + input;
  else if (/^[/\\]{2}/.test(input)) return invalid;
  else return { kind: "other" };
  const authority = /^https?:\/\/([^/?#]+)/i.exec(url)?.[1];
  if (!authority || /[@%]|:$/.test(authority) || unsafe.test(raw)) return invalid;
  try {
    const parsed = new URL(url);
    if (!parsed.hostname || parsed.username || parsed.password || parsed.port === "0") return invalid;
    return { kind: "browser", url };
  } catch {
    return invalid;
  }
}

type OpenPortal = (host: string, method: "portal.open", params: RpcParams<"portal.open">) => Promise<RpcResult<"portal.open">>;
type OpenResult = { kind: "opened"; item: PortalItem } | { kind: "failed"; message: string } | { kind: "stale" };

export function sourceFailureMessage(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  switch (code) {
    case "forbidden": case "unauthorized": return "来源电脑拒绝访问，请确认授权后重试。";
    case "offline": return "来源电脑已断开，请重新连接后重试。";
    case "timeout": return "来源电脑未及时响应，请检查连接后重试。";
    case "unsupported": return "来源电脑暂不支持此操作，请更新后重试。";
    case "bad_request": return "来源电脑未接受此地址，请检查后重试。";
    case "invalid": return "来源或返回信息未通过校验，已停止打开。";
    default: return "未能在来源电脑打开，请检查连接或权限后重试。";
  }
}

/** A click grants no local navigation. The existing per-host RPC alone may create a browser. */
export async function openMobileRemoteLink(
  source: Source, raw: string, call: OpenPortal, current: () => boolean,
): Promise<OpenResult> {
  const { deviceId, key } = source;
  const link = resolveMobileRemoteLink(raw);
  if (!current()) return { kind: "stale" };
  if (link.kind !== "browser" || !deviceId?.trim() || !key?.trim()) {
    return { kind: "failed", message: sourceFailureMessage({ code: "invalid" }) };
  }
  try {
    const response = await call(deviceId, "portal.open", {
      agent: key, kind: "browser", url: link.url, title: "来源电脑网页",
    });
    if (!current()) return { kind: "stale" };
    const item = response?.item;
    if (item?.hostId !== deviceId || item.agentKey !== key || item.kind !== "browser" ||
        typeof item.id !== "string" || !item.id.trim() || item.streamError || !item.canInteract || response.ticket != null) {
      return { kind: "failed", message: sourceFailureMessage({ code: "invalid" }) };
    }
    return { kind: "opened", item };
  } catch (error) {
    return current() ? { kind: "failed", message: sourceFailureMessage(error) } : { kind: "stale" };
  }
}

/** Only a host endpoint can receive a direct file ticket. In particular never
 * probe the handset's own loopback or interpolate a path/userinfo as an address. */
export function usableMobileMediaEndpoint(endpoint: MobileDirectEndpoint | null | undefined): endpoint is MobileDirectEndpoint {
  if (!endpoint || typeof endpoint.addr !== "string" || !Number.isInteger(endpoint.port) ||
      endpoint.port <= 0 || endpoint.port > 65535) return false;
  const addr = endpoint.addr;
  if (!addr || unsafe.test(addr) || /[%/?#@]/.test(addr)) return false;
  try {
    const host = addr.includes(":") && !addr.startsWith("[") ? "[" + addr + "]" : addr;
    const normalized = new URL("http://" + host + ":" + endpoint.port).hostname.toLowerCase();
    return !/^(?:127\.|0\.|(?:.*\.)?localhost\.?$|\[::(?:1|ffff:7f[\da-f]{2}:[\da-f]+)?\]$)/.test(normalized);
  } catch {
    return false;
  }
}

export function checkedMobileMediaTicket(ticket: PortalFileTicket, now: number): PortalFileTicket {
  if (!ticket || ticket.isDir || typeof ticket.token !== "string" || !ticket.token.trim() || /^\.{1,2}$/.test(ticket.token) ||
      !Number.isFinite(ticket.expiresAt) || ticket.expiresAt <= now ||
      !Array.isArray(ticket.addrs) || typeof ticket.entryPath !== "string" ||
      ticket.entryPath.split(/[\\/]/).some(part => part === ".." || part === ".")) {
    throw Object.assign(new Error("媒体授权无效"), { code: "invalid" });
  }
  const addrs = ticket.addrs.filter(addr => usableMobileMediaEndpoint({ addr, port: ticket.port ?? 0 }));
  return { ...ticket, addrs };
}

/** Re-check output of the existing resolver, not a URL supplied by chat text.
 * A direct stream must exactly match a candidate built from this file ticket.
 * Relay responses are opaque sessions below the configured relay mount only. */
export function isAuthorizedMobileStream(
  stream: ResolvedMobileMediaStream, endpoint: MobileDirectEndpoint | null, ticket: PortalFileTicket,
  relay: string | null, directPrefix: string, relayPrefix: string, now: number,
): boolean {
  const { streamUrl, source } = stream;
  if (source === "relay-cache") return streamUrl === null && stream.fallbackReason === "legacy_relay";
  if (!streamUrl || unsafe.test(streamUrl)) return false;
  if (source === "direct") {
    return ticket.expiresAt > now && collectMobileDirectCandidateAddrs(endpoint, ticket).some(candidate =>
      usableMobileMediaEndpoint(candidate) && buildMobileDirectStreamUrl(candidate, ticket, directPrefix) === streamUrl);
  }
  if (source !== "relay-stream" || !relay || (stream.expiresAt && stream.expiresAt <= now)) return false;
  try {
    const base = new URL(relay);
    const url = new URL(streamUrl);
    const prefix = base.pathname.replace(/\/+$/, "") + relayPrefix + "/";
    return /^https?:$/.test(base.protocol) && !base.username && !base.password && base.origin === url.origin && !url.username && !url.password &&
      !url.search && !url.hash && url.pathname.startsWith(prefix) && /^[\w-]+(?:\/[^/]+)?$/.test(url.pathname.slice(prefix.length));
  } catch {
    return false;
  }
}

type SourceIdentity = Pick<Agent, "deviceId" | "key" | "sessionKey" | "sessionClearedAt" | "programPid">;
type SourceOwner = SourceIdentity & { server: string | null; viewer: string | null };
type Snapshot = Pick<SourceOwner, "server" | "viewer"> & {
  self?: string;
  agent?: SourceIdentity;
  host?: { id: string; kind: string; online: boolean };
  link: string;
  direct: boolean;
};
type SourceFault = "offline" | "invalid";

/** A snapshot comparison alone misses A → B → A in a single render batch.
 * Observe only changes to the routing identity/availability, not object identity,
 * render count, agent progress or a seamless relay/direct handover. */
export function watchMobileRemoteSource(
  owner: SourceOwner,
  read: () => Snapshot,
  subscribe: (changed: () => void) => () => void,
  onLost: (fault: SourceFault) => void,
) {
  const { deviceId, key, server, viewer, sessionKey, sessionClearedAt, programPid } = owner;
  function fault(): SourceFault | null {
    const next = read();
    const { agent, host } = next;
    if (!viewer || !server || next.viewer !== viewer || next.server !== server ||
        (next.self != null && next.self !== viewer) || next.link === "unauthorized" ||
        host?.id !== deviceId || host.kind !== "host" || agent?.key !== key ||
        agent.deviceId !== deviceId || agent.sessionKey !== sessionKey ||
        agent.sessionClearedAt !== sessionClearedAt || agent.programPid !== programPid) return "invalid";
    return next.direct || (next.link === "online" && host.online) ? null : "offline";
  }
  let closed = false;
  let generation = 0;
  let previous = fault();
  const unsubscribe = subscribe(() => {
    if (closed) return;
    const next = fault();
    if (next === previous) return;
    previous = next;
    if (next) {
      generation++;
      onLost(next);
    }
  });
  return {
    claim() {
      const atClick = generation;
      const reason = fault();
      return {
        reason,
        valid: () => !closed && !reason && atClick === generation && fault() === null,
      };
    },
    close() {
      closed = true;
      unsubscribe();
    },
  };
}
