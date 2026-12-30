/**
 * Pure helpers & guardrails for Mobile Phone OS 100% In-Phone Source Connect & Subscription setup.
 * Strictly zero `react-native`, `../theme/theme`, `../lib/store`, or `expo-*` imports.
 */
import type { SocialQrPlatform } from "@herdr-pocket/protocol";
import type { FeishuScenarioMode } from "./feishuBotBindings";

export type MobilePhoneConnectMode = "apps" | "rss";

export const FEISHU_SCENARIO_CHIPS: ReadonlyArray<{ value: FeishuScenarioMode; label: string }> = [
  { value: "owner_dm", label: "主人私聊" },
  { value: "work_group_oncall", label: "工作群值守" },
  { value: "multi_bot_war_room", label: "多助理项目群" },
  { value: "quiet_observer", label: "安静观察" },
];

const MOCK_SERVER_PREFIX_RE = /^(?:mock|demo):\/\//i;

export function isDemoRelayAddress(server?: string | null): boolean {
  return Boolean(server && MOCK_SERVER_PREFIX_RE.test(server.trim()));
}

export function resolveInPhonePlatformAccess(
  platform: SocialQrPlatform,
  isMain: boolean,
  assistantName: string,
): { allowed: boolean; reason?: string } {
  if (isMain || platform === "feishu") return { allowed: true };
  return {
    allowed: false,
    reason: `当前对象为协作伙伴「${assistantName}」。该外部应用仅支持绑定到主助理；请切回主助理，或改选飞书为「${assistantName}」单独接入。`,
  };
}

export function validateInPhoneRssUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, message: "请输入 RSS / Atom 或网站地址" };
  if (!/^https?:\/\//i.test(trimmed)) {
    return { ok: false, message: "请输入以 http:// 或 https:// 开头的有效地址" };
  }
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return { ok: false, message: "网址格式有误，请检查后重试" };
    }
    return { ok: true, url: parsed.href };
  } catch {
    return { ok: false, message: "网址格式有误，请检查后重试" };
  }
}

export function formatInPhoneConnectError(err: unknown, fallback: string): string {
  const status =
    typeof err === "object" &&
    err !== null &&
    "status" in err &&
    typeof (err as { status?: unknown }).status === "number"
      ? (err as { status: number }).status
      : null;
  const rawMsg =
    err instanceof Error ? err.message.trim() : typeof err === "string" ? err.trim() : "";
  const lower = rawMsg.toLowerCase();

  if (status === 401 || /\b401\b|unauthorized/.test(lower)) {
    return rawMsg && !/^请求失败|^探测失败|^http\s*401$/i.test(rawMsg)
      ? `登录授权已失效：${rawMsg}`
      : "登录授权已失效，请重新登录中继后再试（HTTP 401）";
  }
  if (status === 403 || /\b403\b|forbidden|无权限|权限不足/.test(lower)) {
    return rawMsg && !/^请求失败|^探测失败|^http\s*403$/i.test(rawMsg)
      ? `暂无接入权限：${rawMsg}`
      : "当前账号暂无接入权限，请联系管理员或在主设备授权（HTTP 403）";
  }
  if (status === 404 || /\b404\b|not_found|not found/.test(lower)) {
    return "当前中继版本暂不支持手机内接入，请升级中继服务后重试（HTTP 404）";
  }
  if (
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /\b(502|503|504)\b|abort|network|failed to fetch/i.test(lower)
  ) {
    return "中继服务暂时不可达，请检查网络与中继状态后重试";
  }
  return rawMsg || fallback;
}

export function formatInPhoneCountdownLabel(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1_000));
  return `${String(Math.floor(totalSec / 60)).padStart(2, "0")}:${String(totalSec % 60).padStart(2, "0")}`;
}

export function safeInPhoneHostLabel(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

export type MobilePhoneSystemBackAction =
  | "pop_child_handler"
  | "exit_dressup"
  | "exit_thread"
  | "exit_update"
  | "dismiss_phone";

/**
 * Resolves Android system Back (`Modal.onRequestClose`) inside the companion phone:
 * pops any active in-phone sub-view one level first, and only dismisses the entire phone
 * sheet when already at a top-level phone tab.
 */
export function resolveMobilePhoneSystemBackAction(state: {
  hasChildBackHandler: boolean;
  activeTab: "messages" | "partners" | "activity" | "sources" | "dressup";
  hasActiveThread: boolean;
  hasActiveUpdate: boolean;
}): MobilePhoneSystemBackAction {
  if (state.hasChildBackHandler) return "pop_child_handler";
  if (state.activeTab === "dressup") return "exit_dressup";
  if (state.activeTab === "messages" && state.hasActiveThread) return "exit_thread";
  if (state.activeTab === "messages" && state.hasActiveUpdate) return "exit_update";
  return "dismiss_phone";
}
