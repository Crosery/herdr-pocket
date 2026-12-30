/**
 * Companion Phone Memo App ("备忘录") client store with strict scope isolation,
 * monotonic version & mutation-sequence fencing, pre-staged offline unsynced draft
 * preservation (never faking persisted/synced state on storage failure), stable
 * idempotent create `requestId`, and soft-delete「最近删除」recovery.
 */
import { createMemoDraftFlightTracker, deriveMemoTitleAndExcerpt, validateAssistantMemoContent, type AssistantMemoAiScope, type AssistantMemoRecord, type GraduatedMemoDraft, type SettledMemoPatch } from "@herdr-pocket/protocol";
import { createStore, settingsStore } from "./store";
import { getActiveToken, restRequest } from "./relay";
import { isMockServer } from "./mock";
import { assertValidMemoListResponse, assertValidMemoMutationResponse, classifyMemoSyncError, createInvalidMemoPayloadError, resolveArchiveCopyDraftKey, validateDemoMemoMutation, type MemoSyncErrorKind } from "./phoneMemoErrors";

export type MemoSyncStatus = "synced" | "saving" | "unsynced";
export interface LocalUnsyncedMemoDraft {
  targetId: string; assistantId: string; content: string; pinned?: boolean; aiReferenceEnabled?: boolean;
  expectedVersion?: number; requestId?: string; submittedContent?: string; submittedPinned?: boolean; submittedAiRef?: boolean;
  draftRev?: number; persistedLocally?: boolean; stageOnly?: boolean; error: string; errorKind?: MemoSyncErrorKind; updatedAt: number;
}
export interface DesktopMemoViewerOwner { server: string | null; deviceId: string | null; token: string | null; }
export interface DesktopMemoOwnerScope extends DesktopMemoViewerOwner { assistantId: string; generationUid: string | null; scopeKey: string; }
export interface PhoneMemoStoreState {
  scopeKey: string; assistantId: string; viewerServer: string | null; viewerDeviceId: string | null;
  memos: AssistantMemoRecord[]; revision: number; loaded: boolean; loading: boolean;
  error: string | null; errorKind: MemoSyncErrorKind | null;
  unsyncedDrafts: Record<string, LocalUnsyncedMemoDraft>; graduatedDrafts: Record<string, GraduatedMemoDraft>; settledPatches: Record<string, SettledMemoPatch>;
}

const STORAGE_PREFIX = "hp_phone_memo_unsynced_v1:";
const DEMO_STORAGE_PREFIX = "hp_phone_memo_demo_v1:";
const boundGenByAssistant = new Map<string, string>();
export function bindPhoneMemoAssistantGeneration(assistantId: string, generationUid?: string): void {
  if (!assistantId || assistantId === "main") return;
  const clean = generationUid?.trim();
  if (clean) boundGenByAssistant.set(assistantId, clean);
  else boundGenByAssistant.delete(assistantId);
}
function makeScopeKey(server: string | null, deviceId: string | null, assistantId: string, generationUid?: string): string {
  return generationUid && assistantId !== "main" ? `${server ?? ""}|${deviceId ?? ""}|${assistantId}|${generationUid}` : `${server ?? ""}|${deviceId ?? ""}|${assistantId}`;
}
function readPersistedDemoMemos(scopeKey: string): AssistantMemoRecord[] {
  try {
    if (typeof localStorage === "undefined") return demoMemos;
    const raw = localStorage.getItem(`${DEMO_STORAGE_PREFIX}${scopeKey}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as AssistantMemoRecord[]) : [];
  } catch { return []; }
}
function writePersistedDemoMemos(scopeKey: string, next: AssistantMemoRecord[]): boolean {
  demoMemos = next;
  try {
    if (typeof localStorage === "undefined") return false;
    localStorage.setItem(`${DEMO_STORAGE_PREFIX}${scopeKey}`, JSON.stringify(next));
    return true;
  } catch { return false; }
}
function readPersistedDrafts(scopeKey: string): Record<string, LocalUnsyncedMemoDraft> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${scopeKey}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, LocalUnsyncedMemoDraft>) : {};
  } catch { return {}; }
}
function writePersistedDrafts(scopeKey: string, drafts: Record<string, LocalUnsyncedMemoDraft>): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    if (Object.keys(drafts).length === 0) localStorage.removeItem(`${STORAGE_PREFIX}${scopeKey}`);
    else localStorage.setItem(`${STORAGE_PREFIX}${scopeKey}`, JSON.stringify(drafts));
    return true;
  } catch { return false; }
}

const INITIAL_STATE: PhoneMemoStoreState = {
  scopeKey: "", assistantId: "main", viewerServer: null, viewerDeviceId: null, memos: [], revision: 0, loaded: false, loading: false, error: null, errorKind: null,
  unsyncedDrafts: {}, graduatedDrafts: {}, settledPatches: {},
};

export const phoneMemoStore = createStore<PhoneMemoStoreState>({
  ...INITIAL_STATE, viewerServer: settingsStore.get().server, viewerDeviceId: settingsStore.get().deviceId,
});
const trustedMemoCacheByScope = new Map<string, { memos: AssistantMemoRecord[]; revision: number }>();
export function capturePhoneMemoOwner(assistantId: string, generationUid?: string | null, owner?: DesktopMemoViewerOwner): DesktopMemoOwnerScope {
  const s = activeViewerScope(assistantId, generationUid, owner);
  return { server: s.server, deviceId: s.deviceId, token: s.token, assistantId: s.assistantId, generationUid: s.generationUid ?? null, scopeKey: s.scopeKey };
}
export function getCurrentPhoneMemoScopeKey(assistantId: string, generationUid?: string | null, owner?: DesktopMemoViewerOwner): string {
  return activeViewerScope(assistantId, generationUid, owner).scopeKey;
}
type DesktopCreateMemoResult = { ok: true; memo: AssistantMemoRecord } | { ok: false; error: string; migratedTargetId?: string };
type DesktopPatchMemoResult = { ok: true; memo: AssistantMemoRecord } | { ok: false; error: string; errorKind?: MemoSyncErrorKind };
const desktopDraftFlight = createMemoDraftFlightTracker<DesktopCreateMemoResult, DesktopPatchMemoResult>();
export function lookupGraduatedPhoneMemoDraft(assistantId: string, draftKey: string, requestId?: string, generationUid?: string | null, owner?: DesktopMemoViewerOwner): GraduatedMemoDraft | undefined {
  return desktopDraftFlight.lookupGraduation(activeViewerScope(assistantId, generationUid, owner).scopeKey, draftKey, requestId);
}
export function lookupSettledPhoneMemoPatch(assistantId: string, memoId: string, fromVersion: number, generationUid?: string | null, owner?: DesktopMemoViewerOwner): SettledMemoPatch | undefined {
  return desktopDraftFlight.resolveCausalPatch(activeViewerScope(assistantId, generationUid, owner).scopeKey, memoId, fromVersion);
}
const savedDesktopSearchQueryByScope = new Map<string, string>();
export function getSavedPhoneMemoSearchQuery(assistantId: string, generationUid?: string | null): string {
  return savedDesktopSearchQueryByScope.get(activeViewerScope(assistantId, generationUid).scopeKey) ?? "";
}
export function setSavedPhoneMemoSearchQuery(assistantId: string, query: string, generationUid?: string | null): void {
  const key = activeViewerScope(assistantId, generationUid).scopeKey;
  if (query) savedDesktopSearchQueryByScope.set(key, query);
  else savedDesktopSearchQueryByScope.delete(key);
}
let pendingDesktopResumeMemoTarget: { assistantId: string; memoId: string } | null = null;
export function setPendingPhoneMemoResume(assistantId: string, memoId?: string): void {
  pendingDesktopResumeMemoTarget = memoId ? { assistantId, memoId } : null;
}
export function consumePendingPhoneMemoResume(assistantId: string): string | undefined {
  if (!pendingDesktopResumeMemoTarget || pendingDesktopResumeMemoTarget.assistantId !== assistantId) return undefined;
  const id = pendingDesktopResumeMemoTarget.memoId;
  pendingDesktopResumeMemoTarget = null;
  return id;
}

interface CapturedScope { server: string | null; deviceId: string | null; token: string | null; assistantId: string; generationUid?: string; scopeKey: string; }

let memoLoadSeq = 0;
let draftRevSeq = 0;
let autoDraftCounter = 0;
let requestIdCounter = 0;
let mutationSeq = 0;
const latestMutationByKey = new Map<string, number>();
const visibleLoadsByScope = new Map<string, Set<number>>();
let demoMemos: AssistantMemoRecord[] = [];
let demoRev = 0;

function activeViewerScope(assistantId: string, explicitGenerationUid?: string | null, owner?: DesktopMemoViewerOwner): CapturedScope {
  const live = settingsStore.get();
  const server = owner ? owner.server : live.server;
  const deviceId = owner ? owner.deviceId : live.deviceId;
  const token = owner ? owner.token : (getActiveToken() ?? null);
  const generationUid = assistantId !== "main"
    ? (explicitGenerationUid !== undefined ? (explicitGenerationUid?.trim() || undefined) : boundGenByAssistant.get(assistantId))
    : undefined;
  return { server, deviceId, token, assistantId, ...(generationUid ? { generationUid } : {}), scopeKey: makeScopeKey(server, deviceId, assistantId, generationUid) };
}

function isSameViewer(captured: CapturedScope): boolean {
  const cur = settingsStore.get();
  return cur.server === captured.server && cur.deviceId === captured.deviceId && (getActiveToken() ?? null) === captured.token;
}

function isActiveScope(captured: CapturedScope): boolean {
  return isSameViewer(captured) && phoneMemoStore.get().scopeKey === captured.scopeKey;
}

function nextRequestId(): string {
  requestIdCounter += 1;
  return `memo_req_${Date.now().toString(36)}_${requestIdCounter}`;
}

/** Allocates a collision-free local draft key that survives cold restarts without overwriting prior offline drafts. */
export function allocateUniqueMemoDraftKey(existing: Readonly<Record<string, unknown>>, graduated?: Readonly<Record<string, unknown>>): string {
  const taken = (k: string) => k in existing || Boolean(graduated && k in graduated);
  if (!taken("new")) return "new";
  const stamp = Date.now().toString(36);
  for (;;) {
    autoDraftCounter += 1;
    const candidate = `new#${stamp}_${autoDraftCounter}_${Math.random().toString(36).slice(2, 6)}`;
    if (!taken(candidate)) return candidate;
  }
}

function nextDraftRev(existing?: LocalUnsyncedMemoDraft): number {
  draftRevSeq = Math.max(draftRevSeq, existing?.draftRev ?? 0) + 1;
  return draftRevSeq;
}

function mutationKey(scopeKey: string, targetId: string): string {
  return `${scopeKey}\0${targetId}`;
}

function startMutation(scopeKey: string, targetId: string): number {
  const seq = ++mutationSeq;
  latestMutationByKey.set(mutationKey(scopeKey, targetId), seq);
  return seq;
}

function isLatestMutation(scopeKey: string, targetId: string, seq: number): boolean {
  return latestMutationByKey.get(mutationKey(scopeKey, targetId)) === seq;
}

function readScopeDrafts(scope: CapturedScope): Record<string, LocalUnsyncedMemoDraft> {
  const cur = phoneMemoStore.get();
  return cur.scopeKey === scope.scopeKey && isSameViewer(scope) ? cur.unsyncedDrafts : readPersistedDrafts(scope.scopeKey);
}

function writeScopeDrafts(scope: CapturedScope, drafts: Record<string, LocalUnsyncedMemoDraft>): boolean {
  const persisted = writePersistedDrafts(scope.scopeKey, drafts);
  if (isActiveScope(scope)) phoneMemoStore.set({ unsyncedDrafts: drafts });
  return persisted;
}

function upsertScopedDraft(
  scope: CapturedScope,
  storageKey: string,
  draft: Omit<LocalUnsyncedMemoDraft, "assistantId" | "updatedAt" | "draftRev" | "persistedLocally">,
  opts?: { expectedRev?: number },
): { draft: LocalUnsyncedMemoDraft; persisted: boolean } {
  const base = readScopeDrafts(scope);
  const existing = base[storageKey];
  if (opts?.expectedRev !== undefined && existing && (existing.draftRev ?? 0) > opts.expectedRev) {
    return { draft: existing, persisted: existing.persistedLocally !== false };
  }
  const rev = nextDraftRev(existing);
  const nextDraft: LocalUnsyncedMemoDraft = {
    ...draft,
    assistantId: scope.assistantId,
    requestId: draft.requestId ?? existing?.requestId,
    submittedContent: draft.submittedContent ?? existing?.submittedContent,
    submittedPinned: draft.submittedPinned ?? existing?.submittedPinned,
    submittedAiRef: draft.submittedAiRef ?? existing?.submittedAiRef,
    draftRev: rev,
    persistedLocally: true,
    updatedAt: Date.now(),
  };
  const next = { ...base, [storageKey]: nextDraft };
  const persisted = writeScopeDrafts(scope, next);
  if (!persisted) {
    const marked = { ...nextDraft, persistedLocally: false };
    const nextMarked = { ...base, [storageKey]: marked };
    if (isActiveScope(scope)) phoneMemoStore.set({ unsyncedDrafts: nextMarked });
    return { draft: marked, persisted: false };
  }
  return { draft: nextDraft, persisted: true };
}

function clearScopedDraftIfCurrent(scope: CapturedScope, storageKey: string, expectedRev?: number): void {
  const base = readScopeDrafts(scope);
  const existing = base[storageKey];
  if (!existing) return;
  if (expectedRev !== undefined && (existing.draftRev ?? 0) > expectedRev) return;
  const next = { ...base };
  delete next[storageKey];
  writeScopeDrafts(scope, next);
}

function mergeMemoMonotonic(list: readonly AssistantMemoRecord[], incoming: AssistantMemoRecord): AssistantMemoRecord[] {
  const existing = list.find((m) => m.id === incoming.id);
  if (existing && existing.version > incoming.version) return list.slice();
  if (existing) return list.map((m) => (m.id === incoming.id ? incoming : m));
  return [incoming, ...list];
}

async function memoApi<T>(server: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  return restRequest<T>(server, path, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    token: getActiveToken() ?? undefined,
    timeoutMs: 12_000,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

export function resetPhoneMemoStore(assistantId = "main"): void {
  memoLoadSeq += 1;
  boundGenByAssistant.clear();
  const scope = activeViewerScope(assistantId);
  visibleLoadsByScope.delete(scope.scopeKey);
  trustedMemoCacheByScope.clear();
  desktopDraftFlight.clearScope(scope.scopeKey);
  savedDesktopSearchQueryByScope.delete(scope.scopeKey);
  phoneMemoStore.set({ ...INITIAL_STATE, viewerServer: scope.server, viewerDeviceId: scope.deviceId, scopeKey: scope.scopeKey, assistantId, unsyncedDrafts: readPersistedDrafts(scope.scopeKey) });
}

export function saveLocalUnsyncedMemoDraft(assistantId: string, draft: Omit<LocalUnsyncedMemoDraft, "assistantId" | "updatedAt">, generationUid?: string | null, owner?: DesktopMemoViewerOwner): boolean {
  const scope = activeViewerScope(assistantId, generationUid, owner);
  const res = upsertScopedDraft(scope, draft.targetId, draft);
  return res.persisted;
}

export function clearLocalUnsyncedMemoDraft(assistantId: string, targetId: string, generationUid?: string | null, owner?: DesktopMemoViewerOwner): void {
  const scope = activeViewerScope(assistantId, generationUid, owner);
  clearScopedDraftIfCurrent(scope, targetId);
}

function resolveCreateDraftSlot(scope: CapturedScope, explicitKey: string | undefined, content: string): { storageKey: string; targetId: string; existing?: LocalUnsyncedMemoDraft } {
  const drafts = readScopeDrafts(scope);
  if (explicitKey) {
    return { storageKey: explicitKey, targetId: explicitKey, existing: drafts[explicitKey] };
  }
  const existingNew = drafts.new;
  if (!existingNew || existingNew.content === content) {
    return { storageKey: "new", targetId: "new", existing: existingNew };
  }
  const uniqueKey = allocateUniqueMemoDraftKey(drafts);
  return { storageKey: uniqueKey, targetId: uniqueKey };
}

export async function loadPhoneMemos(assistantId: string, opts?: { silent?: boolean; generationUid?: string | null }): Promise<AssistantMemoRecord[] | null> {
  const scope = activeViewerScope(assistantId, opts?.generationUid);
  const seq = ++memoLoadSeq;
  const prev = phoneMemoStore.get();
  const switchedScope = prev.scopeKey !== scope.scopeKey;
  const visibleSet = visibleLoadsByScope.get(scope.scopeKey) ?? new Set<number>();
  if (!opts?.silent) {
    visibleSet.add(seq);
    visibleLoadsByScope.set(scope.scopeKey, visibleSet);
  }
  if (switchedScope) {
    const cached = trustedMemoCacheByScope.get(scope.scopeKey);
    phoneMemoStore.set({
      ...INITIAL_STATE, viewerServer: scope.server, viewerDeviceId: scope.deviceId, scopeKey: scope.scopeKey, assistantId,
      memos: cached?.memos ?? [], revision: cached?.revision ?? 0, loaded: Boolean(cached), loading: !opts?.silent,
      unsyncedDrafts: readPersistedDrafts(scope.scopeKey), graduatedDrafts: desktopDraftFlight.graduatedForScope(scope.scopeKey), settledPatches: desktopDraftFlight.settledPatchesForScope(scope.scopeKey),
    });
  } else if (!opts?.silent) {
    phoneMemoStore.set({ loading: true, error: null, errorKind: null });
  }

  const finishVisibleLoad = () => {
    const set = visibleLoadsByScope.get(scope.scopeKey);
    if (set) {
      set.delete(seq);
      if (set.size === 0) visibleLoadsByScope.delete(scope.scopeKey);
    }
    return (visibleLoadsByScope.get(scope.scopeKey)?.size ?? 0) > 0;
  };

  if (!scope.server) {
    const stillLoading = finishVisibleLoad();
    if (isActiveScope(scope)) {
      phoneMemoStore.set((cur) => ({ ...cur, loading: stillLoading, error: "尚未连接服务器，本地草稿已保留", errorKind: "offline" }));
    }
    return null;
  }
  if (isMockServer(scope.server)) {
    const stillLoading = finishVisibleLoad();
    const list = readPersistedDemoMemos(scope.scopeKey).filter((m) => m.assistantId === assistantId);
    demoMemos = list;
    trustedMemoCacheByScope.set(scope.scopeKey, { memos: list, revision: demoRev });
    if (isActiveScope(scope)) phoneMemoStore.set((cur) => ({ ...cur, scopeKey: scope.scopeKey, assistantId, memos: list, revision: demoRev, loaded: true, loading: stillLoading, error: null, errorKind: null }));
    return list;
  }
  try {
    const qs = new URLSearchParams({ assistantId, includeDeleted: "1", ...(scope.generationUid ? { generationUid: scope.generationUid } : {}) });
    const rawRes = await memoApi<unknown>(scope.server, `/v1/assistant/memos?${qs.toString()}`);
    const res = assertValidMemoListResponse(rawRes);
    const stillLoading = finishVisibleLoad();
    if (!isActiveScope(scope)) return null;
    if (seq !== memoLoadSeq) {
      phoneMemoStore.set((cur) => (cur.scopeKey === scope.scopeKey ? { ...cur, loading: stillLoading } : cur));
      return null;
    }
    const memos = res.memos;
    const nextRev = typeof res.revision === "number" ? res.revision : 0;
    phoneMemoStore.set((cur) => {
      if (cur.scopeKey !== scope.scopeKey) return cur;
      if (cur.loaded && nextRev < cur.revision) return { ...cur, loading: stillLoading };
      const rev = Math.max(cur.revision, nextRev);
      trustedMemoCacheByScope.set(scope.scopeKey, { memos, revision: rev });
      return { ...cur, scopeKey: scope.scopeKey, assistantId, memos, revision: rev, loaded: true, loading: stillLoading, error: null, errorKind: null };
    });
    return memos;
  } catch (err) {
    const stillLoading = finishVisibleLoad();
    if (!isActiveScope(scope)) return null;
    if (seq !== memoLoadSeq) {
      phoneMemoStore.set((cur) => (cur.scopeKey === scope.scopeKey ? { ...cur, loading: stillLoading } : cur));
      return null;
    }
    const classified = classifyMemoSyncError(err, "load");
    phoneMemoStore.set((cur) => (cur.scopeKey === scope.scopeKey ? { ...cur, loading: stillLoading, error: classified.message, errorKind: classified.kind } : cur));
    return null;
  }
}

export async function createPhoneMemo(
  assistantId: string,
  input: { content: string; pinned?: boolean; aiReferenceEnabled?: boolean; aiScope?: AssistantMemoAiScope; draftKey?: string; preserveErrorKind?: MemoSyncErrorKind; generationUid?: string | null; owner?: DesktopMemoViewerOwner },
): Promise<DesktopCreateMemoResult> {
  const check = validateAssistantMemoContent(input.content);
  if (!check.ok) return { ok: false, error: check.message };
  const scope = activeViewerScope(assistantId, input.generationUid, input.owner);
  const slot = resolveCreateDraftSlot(scope, input.draftKey, check.content);
  const wantPinned = Boolean(input.pinned);
  const wantAiRef = input.aiReferenceEnabled === true;

  const inFlight = desktopDraftFlight.findInFlight(scope.scopeKey, slot.storageKey);
  if (inFlight) {
    if (inFlight.content === check.content && inFlight.pinned === wantPinned && inFlight.aiRef === wantAiRef) return inFlight.promise;
    const first = await inFlight.promise;
    if (first.ok) return updatePhoneMemo(assistantId, first.memo.id, { content: check.content, pinned: wantPinned, aiReferenceEnabled: wantAiRef, expectedVersion: first.memo.version, generationUid: input.generationUid, owner: input.owner });
  }

  const requestId = slot.existing?.requestId ?? nextRequestId();
  const graduated = desktopDraftFlight.lookupGraduation(scope.scopeKey, slot.storageKey, slot.existing?.requestId);
  if (graduated) {
    if (graduated.syncedContent === check.content && graduated.syncedPinned === wantPinned && graduated.syncedAiRef === wantAiRef) return { ok: true, memo: graduated.memo };
    return updatePhoneMemo(assistantId, graduated.memoId, { content: check.content, pinned: wantPinned, aiReferenceEnabled: wantAiRef, expectedVersion: graduated.version, generationUid: input.generationUid, owner: input.owner });
  }
  const priorSubmittedContent = slot.existing?.submittedContent;
  const priorSubmittedPinned = slot.existing?.submittedPinned;
  const priorSubmittedAiRef = slot.existing?.submittedAiRef;
  const liveGen = scope.assistantId !== "main" ? boundGenByAssistant.get(scope.assistantId) : undefined;
  const viewerChanged = !isSameViewer(scope);
  const genChanged = scope.assistantId !== "main" && Boolean(scope.generationUid) && Boolean(liveGen) && liveGen !== scope.generationUid;
  if (!scope.server || viewerChanged || genChanged) {
    const errLabel = !scope.server ? "离线暂未同步" : viewerChanged ? "账号或设备已切换，内容已保留在原身份本地草稿中" : "原专项助理已变更，内容已保留在原代次本地草稿中";
    const staged = upsertScopedDraft(scope, slot.storageKey, { targetId: slot.targetId, content: check.content, pinned: input.pinned, aiReferenceEnabled: input.aiReferenceEnabled, requestId, error: errLabel, ...(input.preserveErrorKind ? { errorKind: input.preserveErrorKind } : {}) });
    const err = staged.persisted ? (!scope.server ? "离线暂未同步，内容已安全保存在本地草稿" : errLabel) : "离线暂未同步，且本地存储空间不足（刷新页面会丢失，请立即复制备份）";
    if (!staged.persisted && isActiveScope(scope)) {
      const cur = phoneMemoStore.get().unsyncedDrafts;
      if (cur[slot.storageKey]) phoneMemoStore.set({ unsyncedDrafts: { ...cur, [slot.storageKey]: { ...cur[slot.storageKey]!, error: err } } });
    }
    return { ok: false, error: err };
  }

  const runCreate = (async (): Promise<DesktopCreateMemoResult> => {
  const staged = upsertScopedDraft(scope, slot.storageKey, {
    targetId: slot.targetId, content: check.content, pinned: input.pinned, aiReferenceEnabled: input.aiReferenceEnabled, requestId,
    submittedContent: priorSubmittedContent ?? check.content, submittedPinned: priorSubmittedPinned ?? wantPinned, submittedAiRef: priorSubmittedAiRef ?? wantAiRef,
    stageOnly: true, error: "正在同步…", ...(input.preserveErrorKind ? { errorKind: input.preserveErrorKind } : {}),
  });
  const sentRev = staged.draft.draftRev!;
  const mutSeq = startMutation(scope.scopeKey, slot.storageKey);

  if (isMockServer(scope.server!)) {
    const now = Date.now();
    const { title } = deriveMemoTitleAndExcerpt(check.content);
    const memo: AssistantMemoRecord = {
      id: `demo_memo_${now.toString(36)}`, assistantId, content: check.content, title,
      pinned: wantPinned, aiReferenceEnabled: wantAiRef,
      aiScope: input.aiScope ?? "assistant", version: 1, previousVersions: [], createdAt: now, updatedAt: now, deletedAt: null,
    };
    const persisted = writePersistedDemoMemos(scope.scopeKey, [memo, ...readPersistedDemoMemos(scope.scopeKey)]);
    if (!persisted) return { ok: false, error: "演示模式本地存储不可用，未完成持久保存，请先复制备份" };
    demoRev += 1;
    clearScopedDraftIfCurrent(scope, slot.storageKey, sentRev);
    desktopDraftFlight.recordGraduation(scope.scopeKey, slot.storageKey, requestId, memo);
    if (isActiveScope(scope)) phoneMemoStore.set((cur) => ({ ...cur, memos: [memo, ...cur.memos], revision: demoRev, loaded: true, error: null, graduatedDrafts: desktopDraftFlight.graduatedForScope(scope.scopeKey) }));
    return { ok: true, memo };
  }

  try {
    const res = assertValidMemoMutationResponse(await memoApi<unknown>(scope.server!, "/v1/assistant/memos", {
      body: { assistantId, ...(scope.generationUid ? { assistantGenerationUid: scope.generationUid } : {}), requestId, content: check.content, pinned: wantPinned, aiReferenceEnabled: wantAiRef, ...(input.aiScope ? { aiScope: input.aiScope } : {}) },
    }));
    const serverMemo = res.memo;
    const fieldsMatch = serverMemo.deletedAt == null && serverMemo.content === check.content && serverMemo.pinned === wantPinned && serverMemo.aiReferenceEnabled === wantAiRef;
    let finalMemo = serverMemo;
    let finalRevision = res.revision;

    if (!fieldsMatch) {
      const isUntouchedOriginal = serverMemo.deletedAt == null && serverMemo.version === 1 && priorSubmittedContent !== undefined && serverMemo.content === priorSubmittedContent && serverMemo.pinned === (priorSubmittedPinned ?? false) && serverMemo.aiReferenceEnabled === (priorSubmittedAiRef ?? false);
      if (isUntouchedOriginal) {
        try {
          const patched = assertValidMemoMutationResponse(await memoApi<unknown>(scope.server!, `/v1/assistant/memos/${encodeURIComponent(serverMemo.id)}`, { method: "PATCH", body: { content: check.content, pinned: wantPinned, aiReferenceEnabled: wantAiRef, expectedVersion: serverMemo.version, ...(scope.generationUid ? { expectedGenerationUid: scope.generationUid } : {}) } }));
          finalMemo = patched.memo; finalRevision = patched.revision;
        } catch (patchErr) {
          const classified = classifyMemoSyncError(patchErr, "update");
          const errMsg = classified.message;
          const nextDrafts = { ...readScopeDrafts(scope) }; delete nextDrafts[slot.storageKey];
          nextDrafts[serverMemo.id] = { targetId: serverMemo.id, assistantId: scope.assistantId, content: check.content, pinned: wantPinned, aiReferenceEnabled: wantAiRef, expectedVersion: serverMemo.version, draftRev: nextDraftRev(nextDrafts[serverMemo.id]), persistedLocally: true, stageOnly: false, error: errMsg, errorKind: classified.kind, updatedAt: Date.now() };
          writeScopeDrafts(scope, nextDrafts); desktopDraftFlight.recordGraduation(scope.scopeKey, slot.storageKey, requestId, serverMemo);
          if (isActiveScope(scope)) { memoLoadSeq += 1; phoneMemoStore.set((cur) => cur.scopeKey !== scope.scopeKey ? cur : { ...cur, memos: mergeMemoMonotonic(cur.memos, serverMemo), revision: Math.max(cur.revision, res.revision ?? cur.revision), loaded: true, graduatedDrafts: desktopDraftFlight.graduatedForScope(scope.scopeKey) }); }
          return { ok: false, error: errMsg, migratedTargetId: serverMemo.id };
        }
      } else {
        const conflictTargetId = serverMemo.deletedAt != null ? `backup:${serverMemo.id}` : serverMemo.id;
        const conflictMsg = serverMemo.deletedAt != null ? "原备忘录已在另一端删除，已保留你的新修改在本地草稿中，不会自动复活" : "原备忘录已在另一端修改，已保留你的新修改在本地草稿中，请核对后再决定是否更新";
        const nextDrafts = { ...readScopeDrafts(scope) }; delete nextDrafts[slot.storageKey];
        nextDrafts[conflictTargetId] = { targetId: conflictTargetId, assistantId: scope.assistantId, content: check.content, pinned: wantPinned, aiReferenceEnabled: wantAiRef, expectedVersion: 1, draftRev: nextDraftRev(nextDrafts[conflictTargetId]), persistedLocally: true, stageOnly: false, error: conflictMsg, updatedAt: Date.now() };
        writeScopeDrafts(scope, nextDrafts); desktopDraftFlight.recordGraduation(scope.scopeKey, slot.storageKey, requestId, serverMemo);
        if (isActiveScope(scope)) { memoLoadSeq += 1; phoneMemoStore.set((cur) => cur.scopeKey !== scope.scopeKey ? cur : { ...cur, memos: mergeMemoMonotonic(cur.memos, serverMemo), revision: Math.max(cur.revision, res.revision ?? cur.revision), loaded: true, graduatedDrafts: desktopDraftFlight.graduatedForScope(scope.scopeKey) }); }
        return { ok: false, error: conflictMsg, migratedTargetId: conflictTargetId };
      }
    }

    desktopDraftFlight.recordGraduation(scope.scopeKey, slot.storageKey, requestId, finalMemo);
    const latestDrafts = readScopeDrafts(scope);
    const inFlightEdit = latestDrafts[slot.storageKey];
    const editedDuringFlight = Boolean(inFlightEdit && (inFlightEdit.draftRev ?? 0) > sentRev && (inFlightEdit.content !== check.content || Boolean(inFlightEdit.pinned) !== wantPinned || Boolean(inFlightEdit.aiReferenceEnabled) !== wantAiRef));
    if (editedDuringFlight && inFlightEdit) {
      const nextDrafts = { ...latestDrafts }; delete nextDrafts[slot.storageKey];
      nextDrafts[finalMemo.id] = { ...inFlightEdit, targetId: finalMemo.id, expectedVersion: finalMemo.version, requestId: undefined, submittedContent: undefined, submittedPinned: undefined, submittedAiRef: undefined, errorKind: undefined, draftRev: nextDraftRev(nextDrafts[finalMemo.id]), stageOnly: false, error: "有未保存的新修改，请重新同步", updatedAt: Date.now() };
      writeScopeDrafts(scope, nextDrafts);
    } else {
      clearScopedDraftIfCurrent(scope, slot.storageKey);
    }
    if (!isActiveScope(scope)) return { ok: true, memo: finalMemo };
    memoLoadSeq += 1;
    phoneMemoStore.set((cur) => {
      if (cur.scopeKey !== scope.scopeKey) return cur;
      const memos = mergeMemoMonotonic(cur.memos, finalMemo);
      const rev = Math.max(cur.revision, finalRevision ?? cur.revision);
      trustedMemoCacheByScope.set(scope.scopeKey, { memos, revision: rev });
      return { ...cur, memos, revision: rev, loaded: true, error: null, errorKind: null, graduatedDrafts: desktopDraftFlight.graduatedForScope(scope.scopeKey) };
    });
    return { ok: true, memo: finalMemo };
  } catch (err) {
    const baseMsg = classifyMemoSyncError(err, "create").message;
    if (isLatestMutation(scope.scopeKey, slot.storageKey, mutSeq)) {
      const saved = upsertScopedDraft(scope, slot.storageKey, { targetId: slot.targetId, content: check.content, pinned: input.pinned, aiReferenceEnabled: input.aiReferenceEnabled, requestId, stageOnly: false, error: baseMsg, ...(input.preserveErrorKind ? { errorKind: input.preserveErrorKind } : {}) }, { expectedRev: sentRev });
      if (!saved.persisted) return { ok: false, error: `${baseMsg}（本地存储空间不足，刷新页面可能丢失，请先复制备份）` };
    }
    return { ok: false, error: baseMsg };
  }
  })();
  desktopDraftFlight.setInFlight(scope.scopeKey, slot.storageKey, { requestId, content: check.content, pinned: wantPinned, aiRef: wantAiRef, promise: runCreate });
  try { return await runCreate; } finally { desktopDraftFlight.clearInFlight(scope.scopeKey, slot.storageKey, runCreate); }
}

const pendingDesktopNewDeletes = new Map<string, Promise<{ ok: boolean; deleted?: boolean; error?: string; memo?: AssistantMemoRecord; migratedTargetId?: string }>>();
/** Safely deletes a new draft: awaits in-flight POST and ONLY issues DELETE when THIS client's own create is confirmed unconflicted; never deletes on conflict/lost-ACK. */
export async function cancelOrDeleteNewPhoneMemo(assistantId: string, draftKey: string): Promise<{ ok: boolean; deleted?: boolean; error?: string; memo?: AssistantMemoRecord; migratedTargetId?: string }> {
  const scope = activeViewerScope(assistantId);
  const flightKey = `${scope.scopeKey}\0${draftKey}`;
  const existing = pendingDesktopNewDeletes.get(flightKey);
  if (existing) return existing;
  const task = (async () => {
    const inFlight = desktopDraftFlight.findInFlight(scope.scopeKey, draftKey);
    if (inFlight) {
      const created = await inFlight.promise;
      if (!created.ok) return { ok: false, error: created.migratedTargetId ? "云端内容与本地草稿不一致，已保留本地草稿，请先核对后再删除" : "创建结果尚未确认，已保留本地草稿，请核对后再删除", ...(created.migratedTargetId ? { migratedTargetId: created.migratedTargetId } : {}) };
      if (!isSameViewer(scope)) return { ok: false, error: "账号或设备已切换，已取消删除" };
      if (created.memo.content !== inFlight.content || created.memo.pinned !== inFlight.pinned || created.memo.aiReferenceEnabled !== inFlight.aiRef) return { ok: false, error: "云端内容已变化，已保留记录，请先核对后再删除", memo: created.memo };
      const del = await deletePhoneMemo(assistantId, created.memo.id, false, created.memo.version);
      return del.ok ? { ok: true, deleted: true } : { ok: false, error: del.error || "删除失败", memo: created.memo };
    }
    const existingDraft = readScopeDrafts(scope)[draftKey];
    const grad = desktopDraftFlight.lookupGraduation(scope.scopeKey, draftKey, existingDraft?.requestId);
    if (grad) {
      if (existingDraft && (existingDraft.content !== grad.syncedContent || Boolean(existingDraft.pinned) !== grad.syncedPinned || Boolean(existingDraft.aiReferenceEnabled) !== grad.syncedAiRef)) return { ok: false, error: "云端内容与本地草稿不一致，已保留草稿，请先核对后再删除", memo: grad.memo };
      const del = await deletePhoneMemo(assistantId, grad.memoId, false, grad.version);
      return del.ok ? { ok: true, deleted: true } : { ok: false, error: del.error || "删除失败", memo: grad.memo };
    }
    if (existingDraft?.submittedContent !== undefined) return { ok: false, error: "上次提交未收到回执，云端可能已保存，已保留本地草稿，请刷新或核对后再删除" };
    clearScopedDraftIfCurrent(scope, draftKey);
    return { ok: true, deleted: false };
  })();
  pendingDesktopNewDeletes.set(flightKey, task);
  try { return await task; } finally { if (pendingDesktopNewDeletes.get(flightKey) === task) pendingDesktopNewDeletes.delete(flightKey); }
}

export async function updatePhoneMemo(
  assistantId: string,
  id: string,
  patch: { content?: string; pinned?: boolean; aiReferenceEnabled?: boolean; aiScope?: AssistantMemoAiScope; expectedVersion?: number; generationUid?: string | null; owner?: DesktopMemoViewerOwner },
): Promise<DesktopPatchMemoResult> {
  const hasContentEdit = patch.content !== undefined;
  if (hasContentEdit) { const check = validateAssistantMemoContent(patch.content!); if (!check.ok) return { ok: false, error: check.message }; }
  const scope = activeViewerScope(assistantId, patch.generationUid, patch.owner);
  if (typeof patch.expectedVersion === "number") {
    const inFlight = desktopDraftFlight.findInFlightPatch(scope.scopeKey, id);
    if (inFlight && inFlight.expectedVersion === patch.expectedVersion) {
      if (inFlight.content === patch.content && inFlight.pinned === patch.pinned && inFlight.aiRef === patch.aiReferenceEnabled) return inFlight.promise;
      const first = await inFlight.promise;
      if (first.ok) return updatePhoneMemo(assistantId, id, { ...patch, expectedVersion: first.memo.version });
    }
    const settled = desktopDraftFlight.resolveCausalPatch(scope.scopeKey, id, patch.expectedVersion);
    if (settled) {
      const sameFields = (patch.content === undefined || patch.content === settled.syncedContent) && (patch.pinned === undefined || patch.pinned === settled.syncedPinned) && (patch.aiReferenceEnabled === undefined || patch.aiReferenceEnabled === settled.syncedAiRef);
      if (sameFields) return { ok: true, memo: settled.memo };
      patch = { ...patch, expectedVersion: settled.toVersion };
    }
  }
  const effectiveExpectedVersion = patch.expectedVersion;
  const liveGen = scope.assistantId !== "main" ? boundGenByAssistant.get(scope.assistantId) : undefined;
  const viewerChanged = !isSameViewer(scope);
  const genChanged = scope.assistantId !== "main" && Boolean(scope.generationUid) && Boolean(liveGen) && liveGen !== scope.generationUid;
  if (!scope.server || viewerChanged || genChanged) {
    const errLabel = !scope.server ? "离线暂未同步" : viewerChanged ? "账号或设备已切换，修改已保留在原身份本地草稿中" : "原专项助理已变更，修改已保留在原代次本地草稿中";
    if (hasContentEdit) {
      const staged = upsertScopedDraft(scope, id, { targetId: id, content: patch.content!, pinned: patch.pinned, aiReferenceEnabled: patch.aiReferenceEnabled, expectedVersion: effectiveExpectedVersion, error: errLabel });
      return { ok: false, error: staged.persisted ? (!scope.server ? "离线暂未同步，修改已保存在本地草稿" : errLabel) : "离线暂未同步，且本地存储空间不足（刷新页面会丢失，请立即复制备份）" };
    }
    return { ok: false, error: !scope.server ? "离线暂未同步，请联网后重试" : errLabel };
  }

  const runPatch = (async (): Promise<DesktopPatchMemoResult> => {
    let sentRev: number | undefined;
    const mutSeq = startMutation(scope.scopeKey, id);
    if (hasContentEdit) {
      const existingDraft = readScopeDrafts(scope)[id];
      const sameDraft = existingDraft && existingDraft.content === patch.content && Boolean(existingDraft.pinned) === Boolean(patch.pinned) && Boolean(existingDraft.aiReferenceEnabled) === Boolean(patch.aiReferenceEnabled) && existingDraft.expectedVersion === effectiveExpectedVersion;
      sentRev = sameDraft ? (existingDraft.draftRev ?? nextDraftRev(existingDraft)) : undefined;
      if (sentRev === undefined) {
        const pre = upsertScopedDraft(scope, id, { targetId: id, content: patch.content!, pinned: patch.pinned, aiReferenceEnabled: patch.aiReferenceEnabled, expectedVersion: effectiveExpectedVersion, stageOnly: true, error: "正在同步…" });
        sentRev = pre.draft.draftRev!;
      }
    }

    if (isMockServer(scope.server!)) {
      const list = readPersistedDemoMemos(scope.scopeKey);
      const cur = list.find((m) => m.id === id);
      const demoErr = validateDemoMemoMutation(cur, "update", effectiveExpectedVersion);
      if (demoErr || !cur) {
        const err = demoErr || "未找到这条备忘录";
        if (hasContentEdit) upsertScopedDraft(scope, id, { targetId: id, content: patch.content!, pinned: patch.pinned, aiReferenceEnabled: patch.aiReferenceEnabled, expectedVersion: effectiveExpectedVersion, stageOnly: false, error: err }, { expectedRev: sentRev });
        if (isActiveScope(scope)) phoneMemoStore.set((st) => ({ ...st, memos: list.filter((m) => m.assistantId === assistantId), revision: Math.max(st.revision, ...list.map((m) => m.version)) }));
        return { ok: false, error: err };
      }
      const nextContent = patch.content ?? cur.content;
      const prevVersions = hasContentEdit && patch.content !== cur.content ? [...cur.previousVersions, { version: cur.version, content: cur.content, savedAt: cur.updatedAt }] : cur.previousVersions;
      const updated: AssistantMemoRecord = { ...cur, content: nextContent, title: deriveMemoTitleAndExcerpt(nextContent).title, pinned: patch.pinned ?? cur.pinned, aiReferenceEnabled: patch.aiReferenceEnabled ?? cur.aiReferenceEnabled, aiScope: patch.aiScope ?? cur.aiScope, version: cur.version + 1, previousVersions: prevVersions, updatedAt: Date.now() };
      if (!writePersistedDemoMemos(scope.scopeKey, list.map((m) => (m.id === id ? updated : m)))) return { ok: false, error: "演示模式本地存储不可用，修改未完成持久保存" };
      demoRev = Math.max(demoRev + 1, updated.version);
      if (hasContentEdit) clearScopedDraftIfCurrent(scope, id, sentRev);
      if (typeof effectiveExpectedVersion === "number" && updated.version > effectiveExpectedVersion) {
        desktopDraftFlight.recordPatchSettlement(scope.scopeKey, id, effectiveExpectedVersion, updated);
      }
      if (isActiveScope(scope)) {
        phoneMemoStore.set((st) => ({ ...st, memos: mergeMemoMonotonic(st.memos, updated), revision: demoRev, settledPatches: desktopDraftFlight.settledPatchesForScope(scope.scopeKey) }));
      }
      return { ok: true, memo: updated };
    }

    try {
      const { generationUid: _gen, owner: _owner, ...patchBody } = patch;
      const res = assertValidMemoMutationResponse(await memoApi<unknown>(scope.server!, `/v1/assistant/memos/${encodeURIComponent(id)}`, { method: "PATCH", body: scope.generationUid ? { ...patchBody, expectedGenerationUid: scope.generationUid } : patchBody }));
      if (hasContentEdit) {
        const latestDrafts = readScopeDrafts(scope);
        const curD = latestDrafts[id];
        if (curD && sentRev !== undefined && (curD.draftRev ?? 0) > sentRev) {
          writeScopeDrafts(scope, { ...latestDrafts, [id]: { ...curD, expectedVersion: res.memo.version, updatedAt: Date.now() } });
        } else {
          clearScopedDraftIfCurrent(scope, id, sentRev);
        }
      }
      desktopDraftFlight.syncGraduatedMemo(scope.scopeKey, res.memo);
      if (typeof effectiveExpectedVersion === "number" && res.memo.version > effectiveExpectedVersion) {
        desktopDraftFlight.recordPatchSettlement(scope.scopeKey, id, effectiveExpectedVersion, res.memo);
      }
      if (!isActiveScope(scope)) return { ok: true, memo: res.memo };
      memoLoadSeq += 1;
      phoneMemoStore.set((cur) => {
        if (cur.scopeKey !== scope.scopeKey) return cur;
        const memos = mergeMemoMonotonic(cur.memos, res.memo);
        const rev = Math.max(cur.revision, res.revision ?? cur.revision);
        trustedMemoCacheByScope.set(scope.scopeKey, { memos, revision: rev });
        return { ...cur, memos, revision: rev, error: null, errorKind: null, graduatedDrafts: desktopDraftFlight.graduatedForScope(scope.scopeKey), settledPatches: desktopDraftFlight.settledPatchesForScope(scope.scopeKey) };
      });
      return { ok: true, memo: res.memo };
    } catch (err) {
      const classified = classifyMemoSyncError(err, "update");
      const baseMsg = classified.message;
      if (classified.kind === "not_found" && isActiveScope(scope)) {
        phoneMemoStore.set((cur) => {
          if (cur.scopeKey !== scope.scopeKey) return cur;
          const memos = cur.memos.filter((m) => m.id !== id);
          trustedMemoCacheByScope.set(scope.scopeKey, { memos, revision: cur.revision });
          return { ...cur, memos };
        });
      }
      if (hasContentEdit && isLatestMutation(scope.scopeKey, id, mutSeq)) {
        const saved = upsertScopedDraft(scope, id, { targetId: id, content: patch.content!, pinned: patch.pinned, aiReferenceEnabled: patch.aiReferenceEnabled, expectedVersion: effectiveExpectedVersion, stageOnly: false, error: baseMsg, errorKind: classified.kind }, { expectedRev: sentRev });
        if (!saved.persisted) return { ok: false, error: `${baseMsg}（本地存储空间不足，刷新页面可能丢失，请先复制备份）`, errorKind: classified.kind };
      }
      return { ok: false, error: baseMsg, errorKind: classified.kind };
    }
  })();

  if (typeof effectiveExpectedVersion === "number") {
    desktopDraftFlight.setInFlightPatch(scope.scopeKey, id, {
      expectedVersion: effectiveExpectedVersion,
      content: patch.content,
      pinned: patch.pinned,
      aiRef: patch.aiReferenceEnabled,
      promise: runPatch,
    });
  }
  try {
    return await runPatch;
  } finally {
    desktopDraftFlight.clearInFlightPatch(scope.scopeKey, id, runPatch);
  }
}

export async function restorePhoneMemoVersion(
  assistantId: string,
  id: string,
  version: number,
  expectedVersion?: number,
): Promise<{ ok: true; memo: AssistantMemoRecord } | { ok: false; error: string }> {
  const scope = activeViewerScope(assistantId);
  if (!scope.server) return { ok: false, error: "离线状态下无法拉取远端版本恢复" };
  startMutation(scope.scopeKey, id);
  if (isMockServer(scope.server)) {
    const list = readPersistedDemoMemos(scope.scopeKey), cur = list.find((m) => m.id === id);
    const demoErr = validateDemoMemoMutation(cur, "restore_version", expectedVersion);
    if (demoErr || !cur) {
      if (isActiveScope(scope)) phoneMemoStore.set((st) => ({ ...st, memos: list.filter((m) => m.assistantId === assistantId), revision: Math.max(st.revision, ...list.map((m) => m.version)) }));
      return { ok: false, error: demoErr || "未找到该历史版本" };
    }
    const snap = cur.previousVersions.find((v) => v.version === version);
    if (!snap) return { ok: false, error: "未找到该历史版本" };
    return updatePhoneMemo(assistantId, id, { content: snap.content, expectedVersion: expectedVersion ?? cur.version });
  }
  try {
    const res = assertValidMemoMutationResponse(await memoApi<unknown>(scope.server, `/v1/assistant/memos/${encodeURIComponent(id)}/restore-version`, { body: { version, ...(expectedVersion !== undefined ? { expectedVersion } : {}), ...(scope.generationUid ? { expectedGenerationUid: scope.generationUid } : {}) } }));
    clearScopedDraftIfCurrent(scope, id);
    if (!isActiveScope(scope)) return { ok: true, memo: res.memo };
    memoLoadSeq += 1;
    phoneMemoStore.set((cur) => {
      if (cur.scopeKey !== scope.scopeKey) return cur;
      const memos = mergeMemoMonotonic(cur.memos, res.memo), rev = Math.max(cur.revision, res.revision ?? cur.revision);
      trustedMemoCacheByScope.set(scope.scopeKey, { memos, revision: rev });
      return { ...cur, memos, revision: rev };
    });
    return { ok: true, memo: res.memo };
  } catch (err) {
    return { ok: false, error: classifyMemoSyncError(err, "restore").message };
  }
}

export async function deletePhoneMemo(
  assistantId: string,
  id: string,
  permanent = false,
  expectedVersion?: number,
): Promise<{ ok: boolean; error?: string }> {
  const scope = activeViewerScope(assistantId);
  if (!scope.server) return { ok: false, error: "离线无法删除云端备忘录" };
  startMutation(scope.scopeKey, id);
  if (isMockServer(scope.server)) {
    const curList = readPersistedDemoMemos(scope.scopeKey), cur = curList.find((m) => m.id === id);
    const demoErr = validateDemoMemoMutation(cur, permanent ? "purge" : "soft_delete", expectedVersion);
    if (demoErr || !cur) {
      if (isActiveScope(scope)) phoneMemoStore.set((st) => ({ ...st, memos: curList.filter((m) => m.assistantId === assistantId), revision: Math.max(st.revision, ...curList.map((m) => m.version)) }));
      return { ok: false, error: demoErr || "未能确认删除结果，请核对最新列表" };
    }
    const next = permanent ? curList.filter((m) => m.id !== id) : curList.map((m) => (m.id === id ? { ...m, deletedAt: Date.now(), version: m.version + 1 } : m));
    if (!writePersistedDemoMemos(scope.scopeKey, next)) return { ok: false, error: "演示模式本地存储不可用，删除未完成保存" };
    demoRev = Math.max(demoRev + 1, cur.version + 1);
    if (isActiveScope(scope)) { const scoped = next.filter((m) => m.assistantId === assistantId); trustedMemoCacheByScope.set(scope.scopeKey, { memos: scoped, revision: demoRev }); phoneMemoStore.set((st) => ({ ...st, memos: scoped, revision: demoRev })); }
    return { ok: true };
  }
  try {
    const qs = new URLSearchParams();
    if (permanent) qs.set("permanent", "1");
    if (expectedVersion !== undefined) qs.set("expectedVersion", String(expectedVersion));
    if (scope.generationUid) qs.set("generationUid", scope.generationUid);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await memoApi<{ ok?: boolean; memo?: AssistantMemoRecord; revision: number }>(scope.server, `/v1/assistant/memos/${encodeURIComponent(id)}${suffix}`, { method: "DELETE" });
    if (!res || typeof res !== "object" || res.ok === false) throw createInvalidMemoPayloadError();
    clearScopedDraftIfCurrent(scope, id);
    if (!isActiveScope(scope)) return { ok: true };
    memoLoadSeq += 1;
    phoneMemoStore.set((cur) => {
      if (cur.scopeKey !== scope.scopeKey) return cur;
      const memos = permanent || !res.memo ? cur.memos.filter((m) => m.id !== id) : mergeMemoMonotonic(cur.memos, res.memo);
      const rev = Math.max(cur.revision, res.revision ?? cur.revision);
      trustedMemoCacheByScope.set(scope.scopeKey, { memos, revision: rev });
      return { ...cur, memos, revision: rev };
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: classifyMemoSyncError(err, "delete").message };
  }
}

export async function restoreDeletedPhoneMemo(assistantId: string, id: string, expectedVersion?: number): Promise<{ ok: boolean; error?: string }> {
  const scope = activeViewerScope(assistantId);
  if (!scope.server) return { ok: false, error: "离线无法恢复云端备忘录" };
  startMutation(scope.scopeKey, id);
  if (isMockServer(scope.server)) {
    const curList = readPersistedDemoMemos(scope.scopeKey), cur = curList.find((m) => m.id === id);
    const demoErr = validateDemoMemoMutation(cur, "restore", expectedVersion);
    if (demoErr || !cur) {
      if (isActiveScope(scope)) phoneMemoStore.set((st) => ({ ...st, memos: curList.filter((m) => m.assistantId === assistantId), revision: Math.max(st.revision, ...curList.map((m) => m.version)) }));
      return { ok: false, error: demoErr || "恢复失败，请核对最新列表" };
    }
    const next = curList.map((m) => (m.id === id ? { ...m, deletedAt: null, version: m.version + 1 } : m));
    if (!writePersistedDemoMemos(scope.scopeKey, next)) return { ok: false, error: "演示模式本地存储不可用，恢复未完成保存" };
    demoRev = Math.max(demoRev + 1, cur.version + 1);
    if (isActiveScope(scope)) { const scoped = next.filter((m) => m.assistantId === assistantId); trustedMemoCacheByScope.set(scope.scopeKey, { memos: scoped, revision: demoRev }); phoneMemoStore.set((st) => ({ ...st, memos: scoped, revision: demoRev })); }
    return { ok: true };
  }
  try {
    const res = assertValidMemoMutationResponse(await memoApi<unknown>(scope.server, `/v1/assistant/memos/${encodeURIComponent(id)}/restore`, { body: { ...(expectedVersion !== undefined ? { expectedVersion } : {}), ...(scope.generationUid ? { expectedGenerationUid: scope.generationUid } : {}) } }));
    if (isActiveScope(scope)) { memoLoadSeq += 1; phoneMemoStore.set((cur) => { if (cur.scopeKey !== scope.scopeKey) return cur; const memos = mergeMemoMonotonic(cur.memos, res.memo), rev = Math.max(cur.revision, res.revision ?? cur.revision); trustedMemoCacheByScope.set(scope.scopeKey, { memos, revision: rev }); return { ...cur, memos, revision: rev }; }); }
    return { ok: true };
  } catch (err) { return { ok: false, error: classifyMemoSyncError(err, "restore").message }; }
}

export async function fetchArchivedGenerationPhoneMemos(assistantId: string, currentGenUid?: string | null): Promise<{ ok: true; memos: AssistantMemoRecord[] } | { ok: false; error: string }> {
  const scope = activeViewerScope(assistantId, currentGenUid);
  if (!assistantId || assistantId === "main" || !scope.server || isMockServer(scope.server)) return { ok: true, memos: [] };
  try {
    const res = assertValidMemoListResponse(await memoApi<unknown>(scope.server, `/v1/assistant/memos?${new URLSearchParams({ assistantId, allGenerations: "1" }).toString()}`));
    const live = scope.generationUid ?? null;
    return { ok: true, memos: res.memos.filter((m) => m.deletedAt == null && m.assistantId === assistantId && (live ? m.assistantGenerationUid !== live : !m.assistantGenerationUid)) };
  } catch (err) { return { ok: false, error: classifyMemoSyncError(err, "load").message }; }
}
export async function copyArchivedPhoneMemoToCurrent(assistantId: string, memo: AssistantMemoRecord, currentGenUid?: string | null): Promise<DesktopCreateMemoResult> {
  const scope = activeViewerScope(assistantId, currentGenUid);
  const draftKey = resolveArchiveCopyDraftKey(memo.id, memo.content, readScopeDrafts(scope), desktopDraftFlight.graduatedForScope(scope.scopeKey), (k, r) => Boolean(desktopDraftFlight.lookupGraduation(scope.scopeKey, k, r)));
  const res = await createPhoneMemo(assistantId, { content: memo.content, pinned: false, aiReferenceEnabled: false, draftKey, generationUid: currentGenUid ?? null });
  if (res.ok) void loadPhoneMemos(assistantId, { silent: true, generationUid: currentGenUid ?? null });
  return res;
}

let lastObservedMemoViewer = { server: settingsStore.get().server, deviceId: settingsStore.get().deviceId };
settingsStore.subscribe(() => { const n = settingsStore.get(); if (n.server === lastObservedMemoViewer.server && n.deviceId === lastObservedMemoViewer.deviceId) return; lastObservedMemoViewer = { server: n.server, deviceId: n.deviceId }; resetPhoneMemoStore(phoneMemoStore.get().assistantId); });
