/**
 * Real async executor for dynamically unlocked connector tools (`connector_github_api`,
 * `connector_rss_read`, `connector_calendar_sync`, `connector_custom_api`, etc.) plus
 * real 5-IM bridge manual credential verification aligned with `/v1/assistant/social/connect`.
 */
import { createHmac } from "node:crypto";
import {
  CONNECTOR_SETUP_TOOL_NAME,
  getUnlockedToolsForConnectorKind,
  redactSecretPatterns,
  type AssistantConnectorConfig,
  type AssistantConnectorKind,
} from "@herdr-pocket/protocol";
import type { ConfigStore, ConnectorSecretRecord } from "./configstore.ts";
import { assertPublicHttpUrl, type LookupFn } from "./publicWeb.ts";

const MAX_DYNAMIC_RESPONSE_BYTES = 32 * 1024;
const MAX_WEBHOOK_POST_BYTES = 16 * 1024;
const DEFAULT_DYNAMIC_TIMEOUT_MS = 10_000;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const SAFE_RELATIVE_PATH_RE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/?-]{0,240}$/;

export interface ImCredentialVerifyResult {
  ok: boolean;
  message: string;
  imSecret?: ConnectorSecretRecord;
  endpoint?: string;
  accountHint?: string;
  label?: string;
  botName?: string;
  region?: "feishu" | "lark";
  ownerPaired?: boolean;
}

export interface ImBridgeVerifiers {
  feishu: { verifyManualCredentials(appId: string, appSecret: string, region?: "feishu" | "lark"): Promise<{ appName?: string; openId?: string }> };
  qq: { verifyManualCredentials(appId: string, appSecret: string): Promise<{ appId: string }> };
  wechat: { verifyManualCredentials(botToken: string, baseUrl?: string): Promise<{ baseUrl: string }> };
  wecom: { verifyManualCredentials(botId: string, secret: string, wsUrl?: string): Promise<{ botId: string }> };
  dingtalk: { verifyManualCredentials(clientId: string, clientSecret: string): Promise<{ clientId: string }> };
}

/** Reuses the exact 5-IM bridge verifiers from `/v1/assistant/social/connect` for inline setup cards. */
export function createImCredentialVerifier(
  getBridges: () => ImBridgeVerifiers | null,
  getConfig: () => ConfigStore,
): (
  kind: AssistantConnectorKind,
  values: Record<string, string>,
  secrets: Record<string, string>,
  existingConnectorId?: string,
) => Promise<ImCredentialVerifyResult | null> {
  return async (kind, values, secrets, existingConnectorId) => {
    const bridges = getBridges();
    if (!bridges) return null;
    const secretBag = Object.values(secrets).filter(Boolean);
    const prevSecret = existingConnectorId ? getConfig().getConnectorSecret(existingConnectorId) : null;
    const wrapErr = (err: unknown, fallback: string): ImCredentialVerifyResult => ({
      ok: false,
      message: redactSecretPatterns(err instanceof Error ? err.message : "", secretBag).trim() || fallback,
    });

    try {
      if (kind === "feishu") {
        const appId = (values.appId ?? "").trim();
        const appSecret = (secrets.appSecret ?? "").trim();
        const region = values.region === "lark" ? "lark" : "feishu";
        const info = await bridges.feishu.verifyManualCredentials(appId, appSecret, region);
        const preservedOwner = prevSecret?.kind === "feishu" && prevSecret.appId === appId ? prevSecret.ownerOpenId : undefined;
        return {
          ok: true,
          message: preservedOwner ? "飞书凭证验证通过，长连接已启动" : "飞书凭证验证通过，待发送配对码绑定",
          imSecret: {
            kind: "feishu", region, appId, appSecret,
            ...(info.openId ? { botOpenId: info.openId } : {}),
            ...(info.appName ? { botName: info.appName } : {}),
            ...(preservedOwner ? { ownerOpenId: preservedOwner } : {}),
          },
          endpoint: `feishu://${region}/${appId}`,
          accountHint: appId,
          label: info.appName || (region === "lark" ? "Lark" : "飞书"),
          region,
          ...(info.appName ? { botName: info.appName } : {}),
          ownerPaired: Boolean(preservedOwner),
        };
      }
      if (kind === "qq") {
        const appId = (values.appId ?? "").trim();
        const appSecret = (secrets.appSecret ?? "").trim();
        await bridges.qq.verifyManualCredentials(appId, appSecret);
        const preservedOwner = prevSecret?.kind === "qq" && prevSecret.appId === appId ? prevSecret.ownerOpenId : undefined;
        return {
          ok: true,
          message: preservedOwner ? "QQ 凭证验证通过，长连接已启动" : "QQ 凭证验证通过，待在 QQ 发送配对码绑定",
          imSecret: { kind: "qq", appId, appSecret, ...(preservedOwner ? { ownerOpenId: preservedOwner } : {}) },
          endpoint: `qq://bot/${appId}`,
          accountHint: appId,
          label: "QQ",
          ownerPaired: Boolean(preservedOwner),
        };
      }
      if (kind === "wechat") {
        const botToken = (secrets.botToken ?? "").trim();
        const rawBaseUrl = (values.endpoint ?? values.baseUrl ?? "").trim() || undefined;
        const { baseUrl } = await bridges.wechat.verifyManualCredentials(botToken, rawBaseUrl);
        const normalizedBase = baseUrl.replace(/\/+$/, "");
        const preservedOwner = prevSecret?.kind === "wechat" ? prevSecret.ownerIlinkId : undefined;
        return {
          ok: true,
          message: preservedOwner ? "微信凭证有效，长轮询已启动" : "微信凭证有效，待在微信发送认主口令绑定",
          imSecret: { kind: "wechat", botToken, baseUrl: normalizedBase, ...(preservedOwner ? { ownerIlinkId: preservedOwner } : {}) },
          endpoint: `${normalizedBase}/`,
          accountHint: preservedOwner || "微信机器人",
          label: "微信",
          ownerPaired: Boolean(preservedOwner),
        };
      }
      if (kind === "wecom") {
        const botId = (values.botId ?? "").trim();
        const secret = (secrets.secret ?? "").trim();
        const wsUrl = (values.wsUrl ?? "").trim() || undefined;
        await bridges.wecom.verifyManualCredentials(botId, secret, wsUrl);
        const preservedOwner = prevSecret?.kind === "wecom" && prevSecret.botId === botId ? prevSecret.ownerUserId : undefined;
        return {
          ok: true,
          message: preservedOwner ? "企业微信长连接认证通过" : "企业微信认证通过，待在企业微信发送配对码绑定",
          imSecret: { kind: "wecom", botId, secret, ...(wsUrl ? { wsUrl } : {}), ...(preservedOwner ? { ownerUserId: preservedOwner } : {}) },
          endpoint: `wecom://bot/${botId}`,
          accountHint: botId,
          label: "企业微信",
          ownerPaired: Boolean(preservedOwner),
        };
      }
      if (kind === "dingtalk") {
        const clientId = (values.clientId ?? "").trim();
        const clientSecret = (secrets.clientSecret ?? "").trim();
        await bridges.dingtalk.verifyManualCredentials(clientId, clientSecret);
        const preservedOwner = prevSecret?.kind === "dingtalk" && prevSecret.clientId === clientId ? prevSecret.ownerStaffId : undefined;
        return {
          ok: true,
          message: preservedOwner ? "钉钉凭证有效，Stream 长连接已启动" : "钉钉凭证有效，待在钉钉发送配对码绑定",
          imSecret: { kind: "dingtalk", clientId, clientSecret, ...(preservedOwner ? { ownerStaffId: preservedOwner } : {}) },
          endpoint: `dingtalk://app/${clientId}`,
          accountHint: clientId,
          label: "钉钉",
          ownerPaired: Boolean(preservedOwner),
        };
      }
      return null;
    } catch (err) {
      return wrapErr(err, "平台凭证校验失败，请核对后重试");
    }
  };
}

async function readBoundedText(res: Response, maxBytes = MAX_DYNAMIC_RESPONSE_BYTES): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, maxBytes);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
      if (total >= maxBytes) break;
    }
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

async function boundedPublicGet(opts: {
  rawUrl: string;
  headers?: Record<string, string>;
  requireHttps: boolean;
  fetchImpl: typeof fetch;
  lookup?: LookupFn;
  timeoutMs: number;
}): Promise<{ status: number; bodyText: string }> {
  const checkedUrl = await assertPublicHttpUrl(opts.rawUrl, opts.lookup);
  if (opts.requireHttps && checkedUrl.protocol !== "https:") {
    throw new Error("携带加密凭据发起请求时仅允许 HTTPS 地址");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    const res = await opts.fetchImpl(checkedUrl.toString(), {
      method: "GET",
      redirect: "error",
      headers: opts.headers,
      signal: controller.signal,
    });
    const bodyText = await readBoundedText(res);
    return { status: res.status, bodyText };
  } finally {
    clearTimeout(timer);
  }
}

function parseRssEntries(xml: string): Array<{ title: string; link?: string }> {
  const items: Array<{ title: string; link?: string }> = [];
  const blocks = xml.match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) ?? [];
  for (const blk of blocks.slice(0, 12)) {
    const titleM = /<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i.exec(blk);
    const linkM = /<link[^>]*href=["']([^"']+)["']|<link[^>]*>([^<]+)<\/link>/i.exec(blk);
    const title = (titleM?.[1] ?? "").replace(/<[^>]+>/g, "").trim();
    const link = (linkM?.[1] ?? linkM?.[2] ?? "").trim();
    if (title) items.push({ title: title.slice(0, 140), ...(link ? { link: link.slice(0, 240) } : {}) });
  }
  return items;
}

function parseCalendarEvents(icsText: string): Array<{ summary: string; start?: string }> {
  const events: Array<{ summary: string; start?: string }> = [];
  const blocks = icsText.split(/BEGIN:VEVENT/i).slice(1, 21);
  for (const blk of blocks) {
    const sumM = /^SUMMARY(?:;[^:]*)?:(.+)$/im.exec(blk);
    const dtM = /^DTSTART(?:;[^:]*)?:(.+)$/im.exec(blk);
    if (sumM?.[1]) {
      events.push({
        summary: sumM[1].trim().slice(0, 140),
        ...(dtM?.[1] ? { start: dtM[1].trim().slice(0, 48) } : {}),
      });
    }
  }
  return events;
}

export async function executeDynamicConnectorTool(opts: {
  name: string;
  input: Record<string, unknown>;
  config: ConfigStore;
  isConnected: (conn: AssistantConnectorConfig, hasVault: boolean) => boolean;
  fetchImpl?: typeof fetch;
  lookup?: LookupFn;
  timeoutMs?: number;
}): Promise<{ out: string; step: string }> {
  const { name, input, config, isConnected } = opts;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_DYNAMIC_TIMEOUT_MS;
  const reqId = typeof input.connectorId === "string" ? input.connectorId.trim() : "";
  const matching = config
    .effective()
    .connectors.filter(
      (c) =>
        isConnected(c, config.hasConnectorVaultSecret(c.id)) &&
        getUnlockedToolsForConnectorKind(c.kind).includes(name) &&
        (!reqId || c.id === reqId),
    );
  if (!matching.length) {
    return {
      out: `工具 ${name} 所需的外部连接尚未就绪，请先调用 ${CONNECTOR_SETUP_TOOL_NAME} 引导用户接入。`,
      step: `等待连接就绪 · ${name}`,
    };
  }

  const conn = matching[0]!;
  const vault = config.openGenericConnectorSecret(conn.id);
  const secrets = vault?.secrets ?? {};
  const secretBag = Object.values(secrets).filter((s) => s.length > 0);
  const action = typeof input.action === "string" ? input.action.trim() : "status";
  const safeJson = (payload: unknown) => redactSecretPatterns(JSON.stringify(payload), secretBag);

  const statusPayload = {
    ok: true, tool: name, action, connectorId: conn.id, connectorKind: conn.kind,
    label: conn.label, endpoint: conn.endpoint ?? null, accountHint: conn.accountHint ?? null,
    vaultSealed: config.hasConnectorVaultSecret(conn.id), lastTestOk: conn.lastTestOk === true,
  };

  if (action === "status" || action === "describe") {
    return { out: safeJson(statusPayload), step: `查看外部连接 · ${conn.label}` };
  }

  if (name === "connector_email_bridge") {
    return {
      out: safeJson({
        ok: false,
        unsupported: true,
        connectorId: conn.id,
        accountHint: conn.accountHint ?? null,
        message: "当前中继已加密保存邮箱凭据，但暂未内置 IMAP/SMTP 邮件正文拉取与代发客户端，请诚实告知用户并勿编造邮件内容。",
      }),
      step: `检查邮箱能力 · ${conn.label}`,
    };
  }

  try {
    if (name === "connector_github_api") {
      const repo = typeof input.repo === "string" ? input.repo.trim() : "";
      if (!GITHUB_REPO_RE.test(repo)) {
        return { out: safeJson({ ok: false, error: "请提供合法的 owner/repo 仓库名" }), step: `校验 GitHub 参数` };
      }
      const base = (conn.endpoint?.trim() || "https://api.github.com").replace(/\/+$/, "");
      const state = input.state === "closed" || input.state === "all" ? input.state : "open";
      const path =
        action === "list_prs"
          ? `/repos/${repo}/pulls?state=${state}&per_page=10`
          : action === "get_repo"
            ? `/repos/${repo}`
            : `/repos/${repo}/issues?state=${state}&per_page=10`;
      const token = secrets.token ?? "";
      const headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "User-Agent": "Herdr-Pocket",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };
      const res = await boundedPublicGet({ rawUrl: `${base}${path}`, headers, requireHttps: true, fetchImpl, lookup: opts.lookup, timeoutMs });
      if (res.status < 200 || res.status >= 300) {
        return { out: safeJson({ ok: false, status: res.status, error: `GitHub 接口返回 HTTP ${res.status}` }), step: `查询 GitHub 失败` };
      }
      const parsed = JSON.parse(res.bodyText) as unknown;
      if (Array.isArray(parsed)) {
        const items = parsed.slice(0, 10).map((it: Record<string, unknown>) => ({
          number: it.number, title: it.title, state: it.state, html_url: it.html_url,
        }));
        return { out: safeJson({ ok: true, repo, action, count: items.length, items }), step: `已查询 GitHub · ${repo}` };
      }
      const obj = parsed as Record<string, unknown>;
      return {
        out: safeJson({ ok: true, repo, full_name: obj.full_name, open_issues_count: obj.open_issues_count, default_branch: obj.default_branch }),
        step: `已查询 GitHub · ${repo}`,
      };
    }

    if (name === "connector_rss_read") {
      if (!conn.endpoint) return { out: safeJson({ ok: false, error: "缺少 RSS 订阅地址" }), step: "读取 RSS 失败" };
      const res = await boundedPublicGet({ rawUrl: conn.endpoint, headers: { "User-Agent": "Herdr-Pocket" }, requireHttps: false, fetchImpl, lookup: opts.lookup, timeoutMs });
      if (res.status < 200 || res.status >= 300) {
        return { out: safeJson({ ok: false, status: res.status, error: `RSS 订阅源返回 HTTP ${res.status}` }), step: "读取 RSS 失败" };
      }
      const items = parseRssEntries(res.bodyText);
      return { out: safeJson({ ok: true, connectorId: conn.id, count: items.length, items }), step: `已拉取 RSS · ${conn.label}` };
    }

    if (name === "connector_calendar_sync") {
      if (!conn.endpoint) return { out: safeJson({ ok: false, error: "缺少外部日历地址" }), step: "同步外部日历失败" };
      const token = secrets.password || secrets.token || "";
      const headers: Record<string, string> = { "User-Agent": "Herdr-Pocket", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
      const res = await boundedPublicGet({ rawUrl: conn.endpoint, headers, requireHttps: Boolean(token), fetchImpl, lookup: opts.lookup, timeoutMs });
      if (res.status < 200 || res.status >= 300) {
        return { out: safeJson({ ok: false, status: res.status, error: `外部日历返回 HTTP ${res.status}` }), step: "同步外部日历失败" };
      }
      const events = parseCalendarEvents(res.bodyText);
      return { out: safeJson({ ok: true, connectorId: conn.id, count: events.length, events }), step: `已同步日历 · ${conn.label}` };
    }

    if (name === "connector_custom_api") {
      if (!conn.endpoint) return { out: safeJson({ ok: false, error: "缺少外部接口地址" }), step: "查询外部接口失败" };
      const relPath = typeof input.path === "string" && input.path.trim() ? input.path.trim() : "";
      if (relPath && (!SAFE_RELATIVE_PATH_RE.test(relPath) || relPath.includes("..") || relPath.startsWith("//"))) {
        return { out: safeJson({ ok: false, error: "仅允许安全的相对子路径（以单斜杠开头且不含 ..）" }), step: "校验接口路径" };
      }
      const base = conn.endpoint.replace(/\/+$/, "");
      const targetUrl = relPath ? `${base}${relPath}` : conn.endpoint;
      const key = secrets.apiKey || secrets.token || "";
      const headers: Record<string, string> = { "User-Agent": "Herdr-Pocket", ...(key ? { Authorization: `Bearer ${key}` } : {}) };
      const res = await boundedPublicGet({ rawUrl: targetUrl, headers, requireHttps: Boolean(key), fetchImpl, lookup: opts.lookup, timeoutMs });
      return {
        out: safeJson({ ok: res.status >= 200 && res.status < 300, status: res.status, bodyPreview: res.bodyText.slice(0, 2000) }),
        step: `已查询外部接口 · ${conn.label}`,
      };
    }

    if (name === "connector_webhook_dispatch" && (action === "send" || action === "dispatch")) {
      if (!conn.endpoint) return { out: safeJson({ ok: false, error: "缺少 Webhook 目标地址" }), step: "发送 Webhook 失败" };
      const text = typeof input.text === "string" ? input.text.trim() : "";
      const eventName = typeof input.event === "string" && input.event.trim() ? input.event.trim().slice(0, 64) : "assistant.message";
      const extraPayload = input.payload && typeof input.payload === "object" && !Array.isArray(input.payload)
        ? (input.payload as Record<string, unknown>)
        : undefined;
      if (!text && !extraPayload) {
        return { out: safeJson({ ok: false, error: "请提供要发送的 text 或 payload 内容" }), step: "校验 Webhook 参数" };
      }
      const wireBody = redactSecretPatterns(
        JSON.stringify({ event: eventName, ...(text ? { text } : {}), ...(extraPayload ? { payload: extraPayload } : {}), sentAt: new Date().toISOString() }),
        secretBag,
      );
      if (Buffer.byteLength(wireBody, "utf8") > MAX_WEBHOOK_POST_BYTES) {
        return { out: safeJson({ ok: false, error: `Webhook 请求体超出上限（最多 ${MAX_WEBHOOK_POST_BYTES} 字节）` }), step: "校验 Webhook 参数" };
      }
      const token = secrets.token || secrets.apiKey || "";
      const signingSecret = secrets.secret || secrets.signingSecret || "";
      const checkedUrl = await assertPublicHttpUrl(conn.endpoint, opts.lookup);
      if ((token || signingSecret) && checkedUrl.protocol !== "https:") {
        return { out: safeJson({ ok: false, error: "携带加密凭据或签名密钥外发 Webhook 时仅允许 HTTPS 地址" }), step: "发送 Webhook 失败" };
      }
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "User-Agent": "Herdr-Pocket",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(signingSecret ? { "X-Pocket-Signature-256": `sha256=${createHmac("sha256", signingSecret).update(wireBody).digest("hex")}` } : {}),
      };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(checkedUrl.toString(), {
          method: "POST",
          redirect: "error",
          headers,
          body: wireBody,
          signal: controller.signal,
        });
        const bodyText = await readBoundedText(res);
        const ok = res.status >= 200 && res.status < 300;
        return {
          out: safeJson({ ok, status: res.status, connectorId: conn.id, event: eventName, bodyPreview: bodyText.slice(0, 600) }),
          step: ok ? `已触发 Webhook · ${conn.label}` : `Webhook 返回 HTTP ${res.status}`,
        };
      } finally {
        clearTimeout(timer);
      }
    }

    return { out: safeJson(statusPayload), step: `调用外部连接 · ${conn.label}` };
  } catch (err) {
    const safeErr = redactSecretPatterns(err instanceof Error ? err.message : String(err), secretBag) || "外部请求失败";
    return { out: safeJson({ ok: false, error: safeErr }), step: `调用失败 · ${conn.label}` };
  }
}
