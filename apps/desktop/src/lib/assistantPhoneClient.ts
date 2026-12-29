/**
 * Real Relay REST + WebSocket client for 「助理的手机」.
 *
 * - Hydrates isolated threads, real accounts, real partner assistants, and pending approvals
 *   from `/v1/assistant/social-phone/state`.
 * - Dispatches real outbound replies, takeover toggles, idempotent approval decisions, and
 *   explicitly confirmed excerpts with honest delivery receipts (`sent | failed | unverified`).
 * - Handles live `social_phone_event` WebSocket frames with non-intrusive DOM wake guardrails.
 */
import type {
  ServerFrame,
  SocialPhoneAccount,
  SocialPhoneActivityEvent,
  SocialPhoneAssistantIdentity,
  SocialPhoneStateResponse,
  SocialPhoneThread,
} from "@herdr-pocket/protocol";
import { assetUrl } from "./bridge";
import { defaultBotAvatarIdForRole, getBotAvatarOption } from "./botAvatars";
import { isMockServer } from "./mock";
import { getActiveToken, restRequest } from "./relay";
import { settingsStore } from "./store";
import { threadAccount } from "./phoneInbox";
import { phoneNavigationStore } from "./phoneNavigation";
import { resolveStageRailReservedPx, type StageRailMode } from "./assistantStageRail";
import {
  computeAssistantPhoneLayout,
  applySocialPhoneLiveEvent,
  assistantPhoneStore,
  hydrateSocialPhoneSnapshot,
  upsertSocialPhoneThread,
  type AssistantPhoneAccount,
  type AssistantPhoneAccountLiveState,
  type AssistantPhoneIdentityOption,
  type AssistantPhoneLiveActivity,
  type AssistantPhoneLiveStage,
  type AssistantPhoneThread,
  type AssistantPhoneWakeGuards,
} from "./assistantPhoneState";

const PHONE_API_PREFIX = "/v1/assistant/social-phone";

function formatHhMm(ts: number): string {
  const d = new Date(Number.isFinite(ts) && ts > 0 ? ts : Date.now());
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function mapLiveState(raw: SocialPhoneAccount["liveState"], enabled: boolean): AssistantPhoneAccountLiveState {
  if (!enabled || raw === "paused") return "paused";
  if (raw === "connected") return "connected";
  if (raw === "connecting" || raw === "reconnecting") return "connecting";
  if (raw === "needs_pairing" || raw === "needs_credentials") return "needs_pairing";
  if (raw === "failed" || raw === "expired") return "error";
  return "unknown";
}

function mapAccount(a: SocialPhoneAccount): AssistantPhoneAccount {
  return {
    id: a.id,
    bindingId: a.bindingId,
    connectorId: a.connectorId,
    assistantId: a.assistantId,
    channel: a.channel,
    channelLabel: a.channelLabel,
    displayName: a.botName || a.channelLabel,
    accountHint: a.appIdMasked || a.scenario,
    avatarUrl: a.avatarUrl,
    liveState: mapLiveState(a.liveState, a.enabled),
    enabled: a.enabled,
    unreadCount: 0,
    pendingCount: 0,
  };
}

function mapThread(t: SocialPhoneThread): AssistantPhoneThread {
  const expiresMin = t.pendingApproval
    ? Math.max(1, Math.round((t.pendingApproval.expiresAt - Date.now()) / 60_000))
    : 0;
  return {
    id: t.id,
    assistantId: t.assistantId,
    bindingId: t.bindingId,
    connectorId: t.connectorId,
    lastMessageAt: t.lastMessageAt || t.updatedAt,
    channel: t.channel,
    channelLabel: t.channelLabel,
    title: t.title,
    chatType: t.chatType,
    avatarInitial: t.avatarInitial || t.title.slice(0, 1).toUpperCase(),
    timeLabel: formatHhMm(t.lastMessageAt || t.updatedAt),
    senderSummary: t.senderSummary,
    snippet: t.snippet,
    unreadCount: t.unreadCount,
    status: t.status,
    takenOver: t.takenOver,
    messages: t.messages.map((m) => ({
      id: m.id,
      senderKind: m.senderKind,
      senderName: m.senderName,
      text: m.text,
      timeLabel: formatHhMm(m.createdAt),
      quote: m.quote,
      statusTag: m.statusTag,
      deliveryState: m.deliveryState,
      attachments: m.attachments?.map((att) => ({
        id: att.id,
        kind: att.kind === "image" ? "image" : "file",
        url: att.url,
        name: att.name,
        width: att.width,
        height: att.height,
        mimeType: att.mimeType,
      })),
    })),
    ...(t.pendingApproval
      ? {
          pendingApproval: {
            approvalId: t.pendingApproval.approvalId,
            version: t.pendingApproval.version,
            expiresAtLabel: expiresMin > 0 ? `${expiresMin} 分钟内有效` : "已过期",
            identityLine: t.pendingApproval.identityLine,
            draftText: t.pendingApproval.draftText,
            reason: t.pendingApproval.reason,
            resolved: t.pendingApproval.resolved === "expired" ? "rejected" : t.pendingApproval.resolved,
          },
        }
      : {}),
  };
}

function mapAssistantIdentity(a: SocialPhoneAssistantIdentity): AssistantPhoneIdentityOption {
  let avatarSrc = a.avatarUrl;
  let avatarPlate: "light" | "night" | undefined;
  if (!avatarSrc && a.kind === "project") {
    const opt = getBotAvatarOption(a.avatarId || defaultBotAvatarIdForRole("project"));
    avatarSrc = assetUrl(opt.asset);
    avatarPlate = opt.plate;
  }
  return {
    id: a.id,
    name: a.name,
    roleLabel: a.roleLabel,
    avatarSrc,
    avatarPlate,
    roleColor: a.color || (a.kind === "main" ? "#23765a" : "#096b72"),
    generation: a.generation ?? 1,
    generationUid: a.generationUid,
    connectedChannels: a.connectedChannels,
  };
}

function mapPhaseToStage(phase: SocialPhoneActivityEvent["phase"]): AssistantPhoneLiveStage {
  if (phase === "pending_approval") return "awaiting_approval";
  return phase;
}

function activeRelayCreds() {
  const { server, deviceId } = settingsStore.get();
  if (!server || isMockServer(server)) return null;
  const token = getActiveToken();
  if (!token) return null;
  return { server, token, deviceId };
}

type PhoneSession = NonNullable<ReturnType<typeof activeRelayCreds>>;
function currentSession(creds: PhoneSession) {
  const { server, deviceId } = settingsStore.get();
  return (
    !assistantPhoneStore.get().previewActive &&
    creds.server === server &&
    creds.deviceId === deviceId &&
    creds.token === getActiveToken()
  );
}

let inFlightStateRefresh: { session: PhoneSession; request: Promise<boolean> } | null = null;

export async function loadSocialPhoneState(): Promise<boolean> {
  if (assistantPhoneStore.get().previewActive) return false;
  const creds = activeRelayCreds();
  if (!creds) return false;
  if (inFlightStateRefresh && currentSession(inFlightStateRefresh.session)) return inFlightStateRefresh.request;
  const request = (async () => {
    try {
      const res = await restRequest<SocialPhoneStateResponse>(creds.server, `${PHONE_API_PREFIX}/state`, {
        token: creds.token,
      });
      if (!res?.ok || !currentSession(creds)) return false;
      const threads = (res.threads ?? []).map(mapThread);
      const accounts = (res.accounts ?? []).map(mapAccount);
      for (const thread of threads) {
        const account = threadAccount(thread, accounts);
        if (!account) continue;
        account.unreadCount += Math.max(0, thread.unreadCount);
        if (thread.pendingApproval && !thread.pendingApproval.resolved) account.pendingCount++;
      }
      hydrateSocialPhoneSnapshot({
        assistants: (res.assistants ?? []).map(mapAssistantIdentity),
        accounts,
        threads,
        onlineChannelCount: res.onlineChannelCount ?? 0,
      });
      return true;
    } catch {
      return false;
    }
  })();
  inFlightStateRefresh = { session: creds, request };
  try {
    return await request;
  } finally {
    if (inFlightStateRefresh?.request === request) inFlightStateRefresh = null;
  }
}

export async function sendSocialPhoneReplyRemote(
  threadId: string,
  text: string,
): Promise<{ ok: boolean; deliveryState?: "sent" | "failed" | "unverified"; error?: string }> {
  const creds = activeRelayCreds();
  if (!creds) return { ok: false, error: "not_connected" };
  try {
    const res = await restRequest<{
      ok: boolean;
      deliveryState?: "sent" | "failed" | "unverified";
      error?: string;
      thread?: SocialPhoneThread;
    }>(creds.server, `${PHONE_API_PREFIX}/threads/${encodeURIComponent(threadId)}/reply`, {
      token: creds.token,
      method: "POST",
      body: JSON.stringify({ text }),
    });
    if (!currentSession(creds)) return { ok: false, error: "session_changed" };
    if (res.thread) upsertSocialPhoneThread(mapThread(res.thread));
    return { ok: Boolean(res.ok), deliveryState: res.deliveryState, error: res.error };
  } catch (err) {
    return { ok: false, deliveryState: "failed", error: (err as Error).message };
  }
}

export async function toggleSocialPhoneTakeoverRemote(threadId: string, takenOver?: boolean): Promise<boolean> {
  const creds = activeRelayCreds();
  if (!creds) return false;
  try {
    const res = await restRequest<{ ok: boolean; thread?: SocialPhoneThread }>(
      creds.server,
      `${PHONE_API_PREFIX}/threads/${encodeURIComponent(threadId)}/takeover`,
      { token: creds.token, method: "POST", body: JSON.stringify(takenOver === undefined ? {} : { takenOver }) },
    );
    if (!currentSession(creds)) return false;
    if (res.thread) upsertSocialPhoneThread(mapThread(res.thread));
    return Boolean(res.ok);
  } catch {
    return false;
  }
}

export async function markSocialPhoneThreadReadRemote(threadId: string): Promise<void> {
  const creds = activeRelayCreds();
  if (!creds) return;
  try {
    const res = await restRequest<{ ok: boolean; thread?: SocialPhoneThread }>(
      creds.server,
      `${PHONE_API_PREFIX}/threads/${encodeURIComponent(threadId)}/read`,
      { token: creds.token, method: "POST", body: JSON.stringify({}) },
    );
    if (!currentSession(creds)) return;
    if (res.thread) upsertSocialPhoneThread(mapThread(res.thread));
  } catch {
    // Non-fatal read sync.
  }
}

export async function resolveSocialPhoneApprovalRemote(
  approvalId: string,
  action: "approve" | "edit_and_send" | "reject",
  opts?: { text?: string; version?: number },
): Promise<{ ok: boolean; deliveryState?: "sent" | "failed" | "unverified"; error?: string }> {
  const creds = activeRelayCreds();
  if (!creds) return { ok: false, error: "not_connected" };
  try {
    const res = await restRequest<{
      ok: boolean;
      deliveryState?: "sent" | "failed" | "unverified";
      error?: string;
      thread?: SocialPhoneThread;
    }>(creds.server, `${PHONE_API_PREFIX}/approvals/${encodeURIComponent(approvalId)}`, {
      token: creds.token,
      method: "POST",
      body: JSON.stringify({ action, text: opts?.text, version: opts?.version }),
    });
    if (!currentSession(creds)) return { ok: false, error: "session_changed" };
    if (res.thread) upsertSocialPhoneThread(mapThread(res.thread));
    return { ok: Boolean(res.ok), deliveryState: res.deliveryState, error: res.error };
  } catch (err) {
    return { ok: false, deliveryState: "failed", error: (err as Error).message };
  }
}

export async function promoteSocialPhoneExcerptRemote(threadId: string, excerpt: string): Promise<boolean> {
  const creds = activeRelayCreds();
  if (!creds) return false;
  try {
    const res = await restRequest<{ ok: boolean; thread?: SocialPhoneThread }>(
      creds.server,
      `${PHONE_API_PREFIX}/threads/${encodeURIComponent(threadId)}/promote`,
      { token: creds.token, method: "POST", body: JSON.stringify({ confirmed: true, excerpt }) },
    );
    if (!currentSession(creds)) return false;
    if (res.thread) upsertSocialPhoneThread(mapThread(res.thread));
    return Boolean(res.ok);
  } catch {
    return false;
  }
}

let ime = false;
export function trackPhoneComposition() {
  const start = () => {
    ime = true;
  };
  const end = () => {
    ime = false;
  };
  document.addEventListener("compositionstart", start, true);
  document.addEventListener("compositionend", end, true);
  document.addEventListener("blur", end, true);
  return () => {
    document.removeEventListener("compositionstart", start, true);
    document.removeEventListener("compositionend", end, true);
    document.removeEventListener("blur", end, true);
    end();
  };
}

function readDomWakeGuards(event: SocialPhoneActivityEvent): AssistantPhoneWakeGuards {
  const st = assistantPhoneStore.get();
  const bodyEl = typeof document !== "undefined" ? document.querySelector<HTMLElement>(".v3-asst-body") : null;
  const bodyWidth =
    bodyEl && !bodyEl.classList.contains("is-exclusive") && document.visibilityState === "visible"
      ? bodyEl.clientWidth
      : 0;
  const activeEl = typeof document !== "undefined" ? document.activeElement : null;
  const isComposingMain = Boolean(
    activeEl &&
      (activeEl.tagName === "TEXTAREA" ||
        activeEl.tagName === "INPUT" ||
        (activeEl as HTMLElement).isContentEditable) &&
      activeEl.closest(".asst-composer-wrap"),
  );
  const currentThread = st.activeThreadId ? st.threads.find((t) => t.id === st.activeThreadId) : null;
  const rail = resolveStageRailReservedPx(bodyWidth, (bodyEl?.dataset.rail ?? "none") as StageRailMode);
  const layout = computeAssistantPhoneLayout(bodyWidth, rail, true);
  const nav = phoneNavigationStore.get();
  const wouldShiftMainComposer = !st.open && (layout.padLeft > 0 || layout.shouldYieldRightRail);
  return {
    bodyWidth,
    hasOpenModal:
      typeof document !== "undefined" &&
      Boolean(document.querySelector('[role="dialog"], .pk-modal-overlay, .pk-modal')),
    isComposingMain,
    isImeActive: ime,
    isOwnerEditingApproval: Boolean(st.editingApprovalId),
    isOwnerInTakeover: Boolean(currentThread?.takenOver),
    isOwnerViewingOtherThread: Boolean(
      nav.route !== "messages" ||
        nav.page || nav.briefKey || nav.filter !== "all" ||
        st.accountRosterOpen ||
        (st.activeThreadId && st.activeThreadId !== event.threadId),
    ),
    isOwnerViewingOtherAssistant: st.activeAssistantId !== event.assistantId,
    wouldShiftMainComposer,
  };
}

/** Handles incoming Relay `social_phone_event` WebSocket frames. */
export function dispatchSocialPhoneWsFrame(frame: ServerFrame): boolean {
  if (frame.type !== "social_phone_event") return false;
  if (assistantPhoneStore.get().previewActive) return true;
  const ev = frame.event;
  if (!ev || typeof ev.opId !== "string") return true;
  const activity: AssistantPhoneLiveActivity = {
    opId: ev.opId,
    seq: ev.seq,
    turnId: ev.turnId ?? ev.opId,
    isReplay: ev.isReplay,
    settled: ev.settled,
    assistantId: ev.assistantId,
    threadId: ev.threadId,
    threadTitle: ev.targetLabel,
    channel: ev.channel,
    stage: mapPhaseToStage(ev.phase),
    statusText: ev.settled ? "查看完毕" : "",
    updatedAt: ev.ts || Date.now(),
  };
  if (!applySocialPhoneLiveEvent(activity, readDomWakeGuards(ev))) return true;
  if (
    ev.settled ||
    ev.phase === "sent" ||
    ev.phase === "pending_approval" ||
    ev.phase === "failed" ||
    ev.phase === "unverified"
  ) {
    void loadSocialPhoneState();
  }
  return true;
}
