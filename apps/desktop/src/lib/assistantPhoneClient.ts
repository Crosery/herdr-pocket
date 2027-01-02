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
import { collectSocialPhonePages, readPhoneHistoryPage, visiblePhoneMessageIds } from "@herdr-pocket/protocol";
import { defaultBotAvatarIdForRole, getBotAvatarOption } from "./botAvatars";
import { isMockServer } from "./demoIdentity";
import { getActiveToken, normalizeServer, RelayError, restRequest } from "./relay";
import { settingsStore } from "./store";
import { phoneSyncEpoch, phoneSyncFailure, phoneSyncStore } from "./phoneSyncStatus";
import { threadAccount } from "./phoneInbox";
import { currentPhoneOwner, hasPhoneReplyTarget, isPhoneTopic } from "./phoneReplyAccess";
import { phoneNavigationStore } from "./phoneNavigation";
import { resolveStageRailReservedPx, type StageRailMode } from "./assistantStageRail";
import {
  currentPhoneThread,
  samePhoneThread,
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
/** Silent backoff duration (ms) after an older relay returns HTTP 404/unsupported for social-phone endpoints. */
export const SOCIAL_PHONE_UNSUPPORTED_BACKOFF_MS = 10 * 60_000;
const MAX_UNSUPPORTED_SERVERS = 32;

const unsupportedByServer = new Map<string, number>();

function serverCapabilityKey(server: string): string {
  return normalizeServer(server) || server.trim().toLowerCase();
}

export function isSocialPhoneNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if (err instanceof RelayError) {
    return err.httpStatus === 404 || err.code === "not_found" || err.code === "unsupported";
  }
  const rec = err as { httpStatus?: unknown; status?: unknown; code?: unknown };
  return (
    rec.httpStatus === 404 ||
    rec.status === 404 ||
    rec.code === "not_found" ||
    rec.code === "unsupported"
  );
}

/** True when `server` recently returned 404/unsupported for `/v1/assistant/social-phone/*` and should silently back off. */
export function isSocialPhoneUnsupportedForServer(server: string, now = Date.now()): boolean {
  const key = serverCapabilityKey(server);
  if (!key) return false;
  const until = unsupportedByServer.get(key);
  if (until === undefined) return false;
  if (now >= until) {
    unsupportedByServer.delete(key);
    return false;
  }
  return true;
}

export function markSocialPhoneUnsupported(server: string, now = Date.now(), backoffMs = SOCIAL_PHONE_UNSUPPORTED_BACKOFF_MS): void {
  const key = serverCapabilityKey(server);
  if (!key) return;
  unsupportedByServer.delete(key);
  while (unsupportedByServer.size >= MAX_UNSUPPORTED_SERVERS) {
    const oldest = unsupportedByServer.keys().next().value;
    if (oldest === undefined) break;
    unsupportedByServer.delete(oldest);
  }
  unsupportedByServer.set(key, now + Math.max(1_000, backoffMs));
}

export function clearSocialPhoneUnsupported(server?: string): void {
  if (server) {
    const key = serverCapabilityKey(server);
    if (key) unsupportedByServer.delete(key);
  } else {
    unsupportedByServer.clear();
  }
}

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

/** Resolves Relay-relative Social Phone avatar proxy paths (`/v1/assistant/social-phone/avatar/...`) against `server`. */
export function resolveSocialPhoneAssetUrl(rawUrl: string | undefined, server?: string | null): string | undefined {
  if (typeof rawUrl !== "string") return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("//")) return undefined;
  if (/^https?:\/\//i.test(trimmed) || /^blob:/i.test(trimmed) || /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("/")) {
    const base = server ? normalizeServer(server) : "";
    return base ? `${base}${trimmed}` : trimmed;
  }
  return undefined;
}

function mapAccount(a: SocialPhoneAccount, server?: string | null): AssistantPhoneAccount {
  return {
    id: a.id,
    bindingId: a.bindingId,
    connectorId: a.connectorId,
    assistantId: a.assistantId,
    channel: a.channel,
    channelLabel: a.channelLabel,
    displayName: a.botName || a.channelLabel,
    accountHint: a.appIdMasked || a.scenario,
    avatarUrl: resolveSocialPhoneAssetUrl(a.avatarUrl, server),
    liveState: mapLiveState(a.liveState, a.enabled),
    enabled: a.enabled,
    unreadCount: 0,
    pendingCount: 0,
  };
}

/** Only an inbound external message from this precise topic is a valid reply
 * parent. A local message id, group id or topic id is not a message id. */
function topicReplyAnchor(t: SocialPhoneThread): string | undefined {
  if (!isPhoneTopic(t) || !t.roomId?.trim()) return;
  for (let i = t.messages.length - 1; i >= 0; --i) {
    const m = t.messages[i]!;
    if (m.senderKind !== "external" || !m.externalMessageId?.trim()) continue;
    if (m.deliveryState === "failed" || m.deliveryState === "unverified") continue;
    if (m.threadId !== t.id || m.roomId !== t.roomId || m.assistantId !== t.assistantId ||
        m.bindingId !== t.bindingId || m.channel !== t.channel) return;
    return m.externalMessageId.trim();
  }
}

function mapThread(t: SocialPhoneThread, server?: string | null): AssistantPhoneThread {
  const expiresMin = t.pendingApproval
    ? Math.max(1, Math.round((t.pendingApproval.expiresAt - Date.now()) / 60_000))
    : 0;
  return {
    id: t.id,
    assistantId: t.assistantId,
    bindingId: t.bindingId,
    connectorId: t.connectorId,
    roomId: t.roomId,
    externalThreadId: t.externalThreadId,
    topicReplyToMessageId: topicReplyAnchor(t),
    lastMessageAt: t.lastMessageAt || undefined,
    accountAvatarUrl: resolveSocialPhoneAssetUrl(t.accountAvatarUrl, server),
    groupAvatarUrl: resolveSocialPhoneAssetUrl(t.groupAvatarUrl, server),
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
    beforeMessageId: t.beforeMessageId,
    messages: t.messages.map((m) => ({
      id: m.id,
      createdAt: m.createdAt,
      externalMessageId: m.externalMessageId,
      replyToMessageId: m.replyToMessageId,
      senderKind: m.senderKind,
      senderName: m.senderName,
      senderAvatarUrl: resolveSocialPhoneAssetUrl(m.senderAvatarUrl, server),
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
            resolved: t.pendingApproval.resolved === "expired" || t.pendingApproval.resolved === "unverified" ? "rejected" : t.pendingApproval.resolved,
          },
        }
      : {}),
  };
}

function mapAssistantIdentity(a: SocialPhoneAssistantIdentity, server?: string | null): AssistantPhoneIdentityOption {
  let avatarSrc = resolveSocialPhoneAssetUrl(a.avatarUrl, server);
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

function mapActivityEvent(ev: SocialPhoneActivityEvent): AssistantPhoneLiveActivity {
  return {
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
    updatedAt: ev.ts || 0,
  };
}

function mapPhaseToStage(phase: SocialPhoneActivityEvent["phase"]): AssistantPhoneLiveStage {
  if (phase === "pending_approval") return "awaiting_approval";
  return phase;
}

function activeRelayCreds() {
  const { server, deviceId } = settingsStore.get();
  if (!server || isMockServer(server)) return null;
  const token = getActiveToken(server);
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
    creds.token === getActiveToken(server)
  );
}

// The read epoch also changes on socket loss. An already submitted reply or
// approval still owns its REST receipt if the viewer and credentials match.
type SnapshotSession = PhoneSession & { epoch: number };
function currentSnapshot(session: SnapshotSession): boolean {
  return session.epoch === phoneSyncEpoch() && currentSession(session);
}

let inFlightStateRefresh: { session: SnapshotSession; request: Promise<boolean> } | null = null;

// Match the relay REST deadline while retaining the timeout classification:
// an untagged abort is otherwise indistinguishable from a network disconnect.
const PHONE_SYNC_TIMEOUT_MS = 12_000;

export async function loadSocialPhoneState(options?: { manual?: boolean }): Promise<boolean> {
  const { server } = settingsStore.get();
  if (assistantPhoneStore.get().previewActive || isMockServer(server)) return false;
  const auth = activeRelayCreds();
  if (!auth) {
    const reason = server ? "请先登录或重新配对。" : "尚未连接服务器。";
    phoneSyncStore.set({ phase: "error", reason });
    return false;
  }
  const creds: SnapshotSession = { ...auth, epoch: phoneSyncEpoch() };
  if (inFlightStateRefresh && currentSnapshot(inFlightStateRefresh.session)) return inFlightStateRefresh.request;
  if (!options?.manual && isSocialPhoneUnsupportedForServer(creds.server)) {
    phoneSyncStore.set({ phase: "error", reason: phoneSyncFailure({ code: "unsupported" }) });
    return false;
  }
  // Stale-while-revalidate for automatic background refreshes when already `ready`:
  // flipping `phase` back to `"loading"` would turn the open thread composer read-only and
  // unmount the user's focused `<input>`, aborting active typing or IME composition.
  const backgroundRefresh = !options?.manual && phoneSyncStore.get().phase === "ready";
  const request = (async () => {
    const deadline = AbortSignal.timeout?.(PHONE_SYNC_TIMEOUT_MS);
    try {
      const getPage = (query: string) => restRequest<SocialPhoneStateResponse>(creds.server, `${PHONE_API_PREFIX}/state${query}`, {
        token: creds.token,
        signal: deadline,
        timeoutMs: PHONE_SYNC_TIMEOUT_MS,
        cache: "no-store",
        redirect: "error",
      });
      const res = await getPage("");
      if (!currentSnapshot(creds)) return false;
      if (res?.ok !== true) {
        phoneSyncStore.set({ phase: "error", reason: phoneSyncFailure(res) });
        return false;
      }
      const loaded = await collectSocialPhonePages(res, query => {
        if (!currentSnapshot(creds)) throw new Error("手机已切换");
        return getPage(query);
      });
      if (!currentSnapshot(creds)) return false;
      const threads = loaded.map((t) => mapThread(t, creds.server));
      const accounts = (res.accounts ?? []).map((a) => mapAccount(a, creds.server));
      const recentActivity = (res.recentActivity ?? [])
        .filter((ev): ev is SocialPhoneActivityEvent => Boolean(ev && typeof ev.opId === "string"))
        .map(mapActivityEvent);
      for (const thread of threads) {
        const account = threadAccount(thread, accounts);
        if (!account) continue;
        if (!thread.accountAvatarUrl && account.avatarUrl) thread.accountAvatarUrl = account.avatarUrl;
        account.unreadCount += Math.max(0, thread.unreadCount);
        if (thread.pendingApproval && !thread.pendingApproval.resolved) account.pendingCount++;
      }
      hydrateSocialPhoneSnapshot({
        assistants: (res.assistants ?? []).map((a) => mapAssistantIdentity(a, creds.server)),
        accounts,
        threads,
        recentActivity,
        onlineChannelCount: res.onlineChannelCount ?? 0,
      });
      if (!currentSnapshot(creds)) return false;
      clearSocialPhoneUnsupported(creds.server);
      phoneSyncStore.set({ phase: "ready", reason: "" });
      return true;
    } catch (err) {
      if (!currentSnapshot(creds)) return false;
      if (isSocialPhoneNotFoundError(err)) markSocialPhoneUnsupported(creds.server);
      const reason = phoneSyncFailure(deadline?.aborted ? { code: "timeout" } : err);
      phoneSyncStore.set({ phase: "error", reason });
      return false;
    }
  })();
  inFlightStateRefresh = { session: creds, request };
  if (!backgroundRefresh) {
    phoneSyncStore.set({ phase: "loading", reason: "" });
  }
  try {
    return await request;
  } finally {
    if (inFlightStateRefresh?.request === request) inFlightStateRefresh = null;
  }
}

/** The wire path identifies a room by its id only. A cached or ambiguous
 * match must not grant permission to write or acknowledge a different room. */
function currentRemoteRoom(threadId: string, action: "reply" | "handoff" | "read") {
  const phone = assistantPhoneStore.get();
  if (phoneSyncStore.get().phase !== "ready") return;
  const thread = currentPhoneThread(phone, threadId);
  if (!thread || !currentPhoneOwner(phone, thread)) return;
  if (action === "read" || hasPhoneReplyTarget(phone, thread, action)) return thread;
}

function acceptRoomReceipt(expected: AssistantPhoneThread, received?: SocialPhoneThread, server?: string | null): boolean {
  if (!received) return true;
  const thread = mapThread(received, server);
  if (!samePhoneThread(expected, thread)) return false;
  upsertSocialPhoneThread(thread);
  return true;
}

export async function sendSocialPhoneReplyRemote(
  threadId: string,
  text: string,
  opts?: { takeOver?: boolean },
): Promise<{ ok: boolean; deliveryState?: "sent" | "failed" | "unverified"; error?: string }> {
  const expected = currentRemoteRoom(threadId, "reply");
  const creds = activeRelayCreds();
  if (!expected || !creds) return { ok: false, error: "not_connected" };
  try {
    const res = await restRequest<{
      ok: boolean;
      deliveryState?: "sent" | "failed" | "unverified";
      error?: string;
      thread?: SocialPhoneThread;
    }>(creds.server, `${PHONE_API_PREFIX}/threads/${encodeURIComponent(threadId)}/reply`, {
      token: creds.token,
      method: "POST",
      body: JSON.stringify({
        text,
        replyToMessageId: expected.topicReplyToMessageId,
        ...(typeof opts?.takeOver === "boolean" ? { takeOver: opts.takeOver } : {}),
      }),
    });
    if (!currentSession(creds)) return { ok: false, error: "session_changed" };
    if (!acceptRoomReceipt(expected, res.thread, creds.server)) return { ok: false, deliveryState: "unverified" };
    return { ok: Boolean(res.ok), deliveryState: res.deliveryState, error: res.error };
  } catch (err) {
    return { ok: false, deliveryState: "failed", error: (err as Error).message };
  }
}

export async function toggleSocialPhoneTakeoverRemote(threadId: string, takenOver?: boolean): Promise<boolean> {
  const expected = currentRemoteRoom(threadId, "handoff");
  const creds = activeRelayCreds();
  if (!expected || !creds) return false;
  try {
    const res = await restRequest<{ ok: boolean; thread?: SocialPhoneThread }>(
      creds.server,
      `${PHONE_API_PREFIX}/threads/${encodeURIComponent(threadId)}/takeover`,
      { token: creds.token, method: "POST", body: JSON.stringify(takenOver === undefined ? {} : { takenOver }) },
    );
    if (!currentSession(creds)) return false;
    if (!acceptRoomReceipt(expected, res.thread, creds.server)) return false;
    return Boolean(res.ok);
  } catch {
    return false;
  }
}

export async function loadEarlierPhoneMessages(thread: AssistantPhoneThread, before: string): Promise<AssistantPhoneThread> {
  const creds = activeRelayCreds();
  const epoch = phoneSyncEpoch();
  const owner = currentPhoneOwner(assistantPhoneStore.get(), thread);
  if (!creds || !owner || currentRemoteRoom(thread.id, "read") !== thread) throw new Error("原会话不可用");
  const page = await readPhoneHistoryPage(thread, before, owner.generationUid, suffix =>
    restRequest<{ok: boolean; thread: SocialPhoneThread}>(creds.server, PHONE_API_PREFIX + suffix,
      { token: creds.token, timeoutMs: PHONE_SYNC_TIMEOUT_MS, cache: "no-store", redirect: "error" }));
  const current = currentRemoteRoom(thread.id, "read");
  if (!currentSnapshot({ ...creds, epoch }) || !current || !samePhoneThread(current, thread) ||
    currentPhoneOwner(assistantPhoneStore.get(), current)?.generationUid !== owner.generationUid) throw new Error("会话已切换");
  return mapThread(page, creds.server);
}

export async function markSocialPhoneThreadReadRemote(threadId: string, displayed?: AssistantPhoneThread): Promise<void> {
  const expected = currentRemoteRoom(threadId, "read");
  const creds = activeRelayCreds();
  if (!expected || !creds || isSocialPhoneUnsupportedForServer(creds.server)) return;
  if (displayed && !samePhoneThread(expected, displayed)) return;
  const visibleMessageIds = visiblePhoneMessageIds((displayed ?? expected).messages);
  try {
    const res = await restRequest<{ ok: boolean; thread?: SocialPhoneThread }>(
      creds.server,
      `${PHONE_API_PREFIX}/threads/${encodeURIComponent(threadId)}/read`,
      { token: creds.token, method: "POST", body: JSON.stringify({ visibleMessageIds }) },
    );
    clearSocialPhoneUnsupported(creds.server);
    if (!currentSession(creds) || !res.ok) return;
    // A read acknowledges the snapshot we opened. It cannot undo a later
    // handoff (which does not change the last message timestamp).
    if (res.thread && currentPhoneThread(assistantPhoneStore.get(), threadId) === expected &&
      samePhoneThread(expected, mapThread(res.thread, creds.server))) {
      upsertSocialPhoneThread({ ...expected, unreadCount: res.thread.unreadCount });
    }
  } catch (err) {
    if (isSocialPhoneNotFoundError(err)) markSocialPhoneUnsupported(creds.server);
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
    if (res.thread) upsertSocialPhoneThread(mapThread(res.thread, creds.server));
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
    if (res.thread) upsertSocialPhoneThread(mapThread(res.thread, creds.server));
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

/** True while the user is focused on or IME-composing inside any editable field in the Companion Phone. */
export function isPhoneInputActivelyComposing(): boolean {
  if (ime) return true;
  if (typeof document === "undefined") return false;
  const activeEl = document.activeElement as HTMLElement | null;
  if (!activeEl) return false;
  const editable =
    activeEl.tagName === "TEXTAREA" ||
    activeEl.tagName === "INPUT" ||
    activeEl.isContentEditable;
  return Boolean(editable && activeEl.closest('[data-testid="assistant-phone-shell"], .ap-shell'));
}

function readDomWakeGuards(event: SocialPhoneActivityEvent): AssistantPhoneWakeGuards {
  const st = assistantPhoneStore.get();
  const bodyEl = typeof document !== "undefined" ? document.querySelector<HTMLElement>(".v3-asst-body") : null;
  const bodyWidth =
    bodyEl && !bodyEl.classList.contains("is-exclusive") && document.visibilityState === "visible"
      ? bodyEl.clientWidth
      : 0;
  const activeEl = typeof document !== "undefined" ? document.activeElement : null;
  const isEditable = Boolean(
    activeEl &&
      (activeEl.tagName === "TEXTAREA" ||
        activeEl.tagName === "INPUT" ||
        (activeEl as HTMLElement).isContentEditable),
  );
  const isComposingMain = Boolean(isEditable && activeEl?.closest(".asst-composer-wrap"));
  const isComposingPhone = Boolean(isEditable && activeEl?.closest('[data-testid="assistant-phone-shell"], .ap-shell'));
  const currentThread = currentPhoneThread(st, st.activeThreadId);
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
    isComposingPhone,
    isImeActive: ime,
    isOwnerEditingApproval: Boolean(st.editingApprovalId),
    isOwnerInTakeover: Boolean(currentThread?.takenOver),
    isOwnerViewingOtherThread: Boolean(
      nav.route !== "messages" ||
        nav.page || nav.teamRoom || nav.briefKey || nav.filter !== "all" ||
        st.accountRosterOpen ||
        (st.activeThreadId && st.activeThreadId !== event.threadId),
    ),
    isOwnerViewingOtherAssistant: st.activeAssistantId !== event.assistantId,
    wouldShiftMainComposer,
    allowAutoExpand: false,
  };
}

/** Handles incoming Relay `social_phone_event` WebSocket frames. */
export function dispatchSocialPhoneWsFrame(frame: ServerFrame): boolean {
  if (frame.type !== "social_phone_event") return false;
  if (assistantPhoneStore.get().previewActive) return true;
  const ev = frame.event;
  if (!ev || typeof ev.opId !== "string") return true;
  const activity = mapActivityEvent(ev);
  const activeServer = settingsStore.get().server;
  if (activeServer) clearSocialPhoneUnsupported(activeServer);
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
