import type { PortalItem } from "@herdr-pocket/protocol";

/** A link belongs to the producing surface, never to the currently focused tab. */
export interface RemoteLinkSource {
  readonly deviceId: string;
  readonly agentKey?: string;
  readonly sessionScopeKey?: string;
  readonly isCurrent?: () => boolean;
  readonly notify?: (text: string, options?: {
    tone?: "info" | "error";
    action?: { label: string; onClick: () => void };
  }) => void;
  readonly present?: (item: PortalItem) => void;
  /** Optional 0ms hook invoked strictly after synchronous validation passes; returns an opaque pending token. */
  readonly onOpening?: (info: { readonly deviceId: string; readonly agentKey?: string; readonly url: string }) => string | null | undefined;
  /** Optional hook invoked strictly after `beforePublish` validates the server response. */
  readonly onOpened?: (pendingId: string | null | undefined, item: PortalItem) => void;
  /** Optional rollback hook invoked on any validation rejection, timeout, or runtime failure. */
  readonly onOpenFailed?: (pendingId: string | null | undefined, issue: RemoteLinkIssue) => void;
}

const LOCAL_ADDRESS = /^(?:localhost\.?|(?:\d{1,3}\.){3}\d{1,3}|\[[\da-f:.]+\])(?=[:/?#]|$)/i;
const NAMED_INTRANET = /^(?:[a-z\d-]+\.)+(?:local|lan|internal):\d/i;
const UNSAFE_TEXT = /[\s\u0000-\u001f\u007f\\]/;

/** Validate the authority without reserializing the original path, escapes, query or fragment. */
export function normalizeRemoteAddress(raw: string): string | null {
  if (!raw || UNSAFE_TEXT.test(raw)) return null;
  let url: string;
  if (/^https?:\/\//i.test(raw)) url = raw;
  else if (/^:\d/.test(raw)) url = "http://127.0.0.1" + raw;
  else if (LOCAL_ADDRESS.test(raw) || NAMED_INTRANET.test(raw)) url = "http://" + raw;
  else return null;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(url)?.[1];
  if (!authority || /[@%]|:$/.test(authority)) return null;
  try {
    const parsed = new URL(url);
    if (!parsed.hostname || parsed.username || parsed.password || parsed.port === "0") return null;
    return url;
  } catch {
    return null;
  }
}

export interface RemoteAddressMatch { start: number; end: number; raw: string }

// A match starts at a token boundary, not at the colon in file:line, a time,
// a different scheme, or a suffix of an authority containing credentials.
const ADDRESS = /(^|[\s<>"'\x60({=,;，。；：、【（“‘])((?:https?:\/\/|localhost\.?(?=[:/?#\s]|$)|(?:\d{1,3}\.){3}\d{1,3}|\[[\da-f:.]+\]|(?:[a-z\d-]+\.)+(?:local|lan|internal):\d|:\d)[^\s<>"'\x60，。；：、【】（）“”‘’！？]*)/gi;
const CLOSERS = new Map([[")", "("], ["]", "["], ["}", "{"]]);

function trimSentenceEnd(token: string): string {
  let end = token.length;
  const excess = new Map<string, number>();
  while (end) {
    const c = token[end - 1]!;
    if (/[.,;!]/.test(c)) { end--; continue; }
    const opener = CLOSERS.get(c);
    if (!opener) break;
    const unmatched = excess.get(c) ?? (token.split(c).length - token.split(opener).length);
    if (unmatched <= 0) break;
    excess.set(c, unmatched - 1);
    end--;
  }
  return token.slice(0, end);
}

/** UTF-16 indices, end exclusive. Terminal callers convert these into display cells. */
export function findRemoteAddresses(text: string): RemoteAddressMatch[] {
  const out: RemoteAddressMatch[] = [];
  for (const match of text.matchAll(ADDRESS)) {
    const raw = trimSentenceEnd(match[2]!);
    if (!normalizeRemoteAddress(raw)) continue;
    const start = match.index! + match[1]!.length;
    out.push({ start, end: start + raw.length, raw });
  }
  return out;
}

export type RemoteLinkIssue = "invalid" | "changed" | "offline" | "denied" | "unsupported" | "timeout" | "failed";
const REASONS: Record<RemoteLinkIssue, string> = {
  invalid: "来源电脑的地址无效，已停止打开。",
  changed: "来源电脑或会话已变化，请回到原会话重试。",
  offline: "来源电脑已断开，请重新连接后重试。",
  denied: "来源电脑拒绝访问，请确认权限后重试。",
  unsupported: "来源电脑暂不支持此预览，请更新后重试。",
  timeout: "来源电脑未及时响应，请稍后重试。",
  failed: "来源电脑未能打开此内容，请检查连接和权限后重试。",
};

/** Map to a closed vocabulary: remote errors can contain the entire signed URL. */
export function remoteLinkIssue(error: unknown): RemoteLinkIssue {
  const e = error as { code?: unknown; message?: unknown } | null;
  const reason = typeof error === "string" ? error : [e?.code, e?.message].filter(x => typeof x === "string").join(" ");
  if (/offline|disconnect|not connected|离线|断开/i.test(reason)) return "offline";
  if (/forbidden|denied|unauthor|permission|拒绝|权限|授权/i.test(reason)) return "denied";
  if (/unsupported|not supported|not_found|unknown method|不支持/i.test(reason)) return "unsupported";
  if (/timeout|timed out|超时/i.test(reason)) return "timeout";
  return "failed";
}

export function notifyRemoteFailure(
  source: RemoteLinkSource, issue: RemoteLinkIssue, copy?: () => Promise<boolean>, label = "复制地址",
) {
  source.notify?.(REASONS[issue], {
    tone: "error",
    ...(copy && issue !== "invalid" && issue !== "changed" ? {
      action: {
        label, onClick: async () => {
          if (source.isCurrent?.() === false) return;
          const copied = await copy().catch(() => false);
          source.notify?.(copied ? "已复制" : "未能复制，请手动选择原文。", { tone: copied ? "info" : "error" });
        },
      },
    } : {}),
  });
}

export type RemotePortalRequest = { kind: "browser"; agent?: string; url: string };
export type RemotePortalResponse = { item: PortalItem; ticket?: unknown };
export type RemotePortalOpen = (
  deviceId: string, request: RemotePortalRequest, beforePublish: (res: RemotePortalResponse) => void,
  beforeDispatch: () => void,
) => Promise<RemotePortalResponse>;

export interface RemoteLinkRuntime {
  validate: (source: RemoteLinkSource) => RemoteLinkIssue | null;
  open: RemotePortalOpen;
  copy: (text: string) => Promise<boolean>;
}

/** Validate both sides of the async boundary, including before the portal store
 * commits. A browser response must never provide a reusable file ticket. */
export async function openSourceBrowser(
  source: RemoteLinkSource, raw: string, runtime: RemoteLinkRuntime,
): Promise<boolean> {
  const url = normalizeRemoteAddress(raw);
  const { deviceId, agentKey } = source;
  const fail = (reason: RemoteLinkIssue) => {
    notifyRemoteFailure(source, reason, () => runtime.copy(raw));
    return false;
  };
  if (!url) return fail("invalid");
  if (!deviceId.trim() || (agentKey !== undefined && !agentKey.trim())) return fail("changed");
  const validate = () => source.isCurrent?.() === false ? "changed" : runtime.validate(source);
  const initial = validate();
  if (initial) return fail(initial);
  let rejected: RemoteLinkIssue | null = null;
  let pendingId: string | null | undefined;
  function beforePublish(result: RemotePortalResponse) {
    const item = result?.item;
    rejected = validate();
    if (!rejected && (!item?.id?.trim() || item.hostId !== deviceId || item.agentKey !== agentKey ||
      item.kind !== "browser" || result.ticket != null)) rejected = "changed";
    if (!rejected && item.streamError) rejected = remoteLinkIssue(item.streamError);
    if (!rejected && !item.canInteract) rejected = "unsupported";
    if (rejected) throw new Error("Source browser rejected");
  }
  try {
    pendingId = source.onOpening?.({ deviceId, agentKey, url });
    const res = await runtime.open(deviceId, { kind: "browser", url, ...(agentKey ? { agent: agentKey } : {}) }, beforePublish, () => {
      rejected = validate();
      if (rejected) throw new Error("Source changed before dispatch");
    });
    beforePublish(res);
    if (source.onOpened) source.onOpened(pendingId, res.item);
    else source.present?.(res.item);
    return true;
  } catch (error) {
    const issue = rejected ?? validate() ?? remoteLinkIssue(error);
    source.onOpenFailed?.(pendingId, issue);
    return fail(issue);
  }
}
