/**
 * Native Mobile (Android & iOS) Companion Phone Memo App ("备忘录") store.
 *
 * Mirrors desktop `phoneMemoStore.ts` invariants:
 * - Strict `(server, deviceId, assistantId)` scope isolation across switches (late results write ONLY to their originally captured scope).
 * - Pre-staged offline unsynced drafts persisted via `safeAsyncStorage` with honest failure reporting (`persistedLocally: false` on storage full).
 * - Stable idempotent `requestId` per create draft & monotonic version/mutation-sequence/draftRev fencing.
 * - Pure TypeScript / Zustand (zero RN runtime imports so every invariant runs directly in Node tests).
 */
import { create } from "zustand";
import { createMemoDraftFlightTracker, deriveMemoTitleAndExcerpt, validateAssistantMemoContent, type AssistantMemoAiScope, type AssistantMemoRecord, type GraduatedMemoDraft, type SettledMemoPatch } from "@herdr-pocket/protocol";
import * as storeMod from "./store";
const fallbackMemStorage = new Map<string, string>();
const safeAsyncStorage = storeMod.safeAsyncStorage ?? {
  getItem: async (k: string) => fallbackMemStorage.get(k) ?? null,
  setItem: async (k: string, v: string) => { fallbackMemStorage.set(k, v); },
  removeItem: async (k: string) => { fallbackMemStorage.delete(k); },
};
const useSettings = storeMod.useSettings;
import { isMockServer } from "./mock";
import { assertValidMobileMemoListResponse, assertValidMobileMemoMutationResponse, classifyMobileMemoSyncError, createInvalidMobileMemoPayloadError, extractMobileMemoHttpError, resolveArchiveCopyDraftKey, validateMobileDemoMemoMutation, type MobileMemoSyncErrorKind } from "./mobilePhoneMemoErrors";
import { cancelPendingMobileMemoGraphReturn, confirmMobileMemoGraphExplicitReturn, consumeExplicitMobileMemoGraphReturn as consumeRawExplicitMemoGraphReturn, peekPendingMobileMemoGraphReturn, registerMobileMemoGraphReturn as registerRawMemoGraphReturn, resolveMobileProjectSeatFingerprint, type ConsumeMobileMemoGraphReturnOptions, type MobileMemoGraphReturnTarget } from "./mobileMemoGraphReturn";

export interface MobileUnsyncedMemoDraft {
  targetId: string; assistantId: string; content: string; pinned?: boolean; aiReferenceEnabled?: boolean;
  expectedVersion?: number; requestId?: string; submittedContent?: string; submittedPinned?: boolean; submittedAiRef?: boolean;
  draftRev?: number; persistedLocally?: boolean; stageOnly?: boolean; error: string; errorKind?: MobileMemoSyncErrorKind; updatedAt: number;
}
export interface MobileMemoViewerOwner { server: string | null; deviceId: string | null; }
export interface MobileMemoOwnerScope extends MobileMemoViewerOwner { assistantId: string; generationUid: string | null; scopeKey: string; }
export interface MobilePhoneMemoState {
  scopeKey: string; assistantId: string; viewerServer: string | null; viewerDeviceId: string | null;
  memos: AssistantMemoRecord[]; revision: number; loaded: boolean; loading: boolean;
  error: string | null; errorKind: MobileMemoSyncErrorKind | null;
  unsyncedDrafts: Record<string, MobileUnsyncedMemoDraft>; graduatedDrafts: Record<string, GraduatedMemoDraft>; settledPatches: Record<string, SettledMemoPatch>;
}

const STORAGE_PREFIX = "hp_mobile_phone_memo_unsynced_v1:";
const DEMO_STORAGE_PREFIX = "hp_mobile_phone_memo_demo_v1:";
const boundMobileGenByAssistant = new Map<string, string>();
export function bindMobilePhoneMemoAssistantGeneration(assistantId: string, generationUid?: string): void {
  if (!assistantId || assistantId === "main") return;
  const clean = generationUid?.trim();
  if (clean) boundMobileGenByAssistant.set(assistantId, clean);
  else boundMobileGenByAssistant.delete(assistantId);
}
const makeBaseScopeKey = (server: string | null, deviceId: string | null, assistantId: string) => `${server ?? ""}|${deviceId ?? ""}|${assistantId}`;
const makeScopeKey = (server: string | null, deviceId: string | null, assistantId: string, generationUid?: string) =>
  generationUid && assistantId !== "main" ? `${server ?? ""}|${deviceId ?? ""}|${assistantId}|${generationUid}` : `${server ?? ""}|${deviceId ?? ""}|${assistantId}`;
async function readPersistedDemoMemos(scopeKey: string): Promise<AssistantMemoRecord[]> {
  try {
    const raw = await safeAsyncStorage.getItem(`${DEMO_STORAGE_PREFIX}${scopeKey}`);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(parsed) ? (parsed as AssistantMemoRecord[]) : [];
  } catch { return []; }
}
async function writePersistedDemoMemos(scopeKey: string, next: AssistantMemoRecord[]): Promise<boolean> {
  demoMemos = next;
  try {
    const key = `${DEMO_STORAGE_PREFIX}${scopeKey}`;
    const serialized = JSON.stringify(next);
    await safeAsyncStorage.setItem(key, serialized);
    return (await safeAsyncStorage.getItem(key)) === serialized;
  } catch { return false; }
}
async function readPersistedDrafts(scopeKey: string): Promise<Record<string, MobileUnsyncedMemoDraft>> {
  try {
    const raw = await safeAsyncStorage.getItem(`${STORAGE_PREFIX}${scopeKey}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, MobileUnsyncedMemoDraft>) : {};
  } catch { return {}; }
}
async function writePersistedDrafts(scopeKey: string, drafts: Record<string, MobileUnsyncedMemoDraft>): Promise<boolean> {
  try {
    const key = `${STORAGE_PREFIX}${scopeKey}`;
    if (Object.keys(drafts).length === 0) { await safeAsyncStorage.removeItem(key); return true; }
    const serialized = JSON.stringify(drafts);
    await safeAsyncStorage.setItem(key, serialized);
    return (await safeAsyncStorage.getItem(key)) === serialized;
  } catch { return false; }
}

const INITIAL_STATE: MobilePhoneMemoState = {
  scopeKey: "", assistantId: "main", viewerServer: null, viewerDeviceId: null, memos: [], revision: 0, loaded: false, loading: false, error: null, errorKind: null,
  unsyncedDrafts: {}, graduatedDrafts: {}, settledPatches: {},
};

export const useMobilePhoneMemos = create<MobilePhoneMemoState>(() => {
  const { server, deviceId } = useSettings.getState();
  return { ...INITIAL_STATE, viewerServer: server, viewerDeviceId: deviceId };
});
const trustedMobileMemoCacheByScope = new Map<string, { memos: AssistantMemoRecord[]; revision: number }>();
export function captureMobileMemoOwner(assistantId: string, generationUid?: string | null, owner?: MobileMemoViewerOwner): MobileMemoOwnerScope {
  const s = captureScope(assistantId, generationUid, owner);
  return { server: s.server, deviceId: s.deviceId, assistantId: s.assistantId, generationUid: s.generationUid ?? null, scopeKey: s.scopeKey };
}
export function getCurrentMobileMemoScopeKey(assistantId: string, generationUid?: string | null, owner?: MobileMemoViewerOwner): string {
  return captureScope(assistantId, generationUid, owner).scopeKey;
}
type MobileCreateMemoResult = { ok: true; memo: AssistantMemoRecord } | { ok: false; error: string; migratedTargetId?: string };
type MobilePatchMemoResult = { ok: true; memo: AssistantMemoRecord } | { ok: false; error: string; errorKind?: MobileMemoSyncErrorKind };
const mobileDraftFlight = createMemoDraftFlightTracker<MobileCreateMemoResult, MobilePatchMemoResult>();
export function lookupGraduatedMobileMemoDraft(assistantId: string, draftKey: string, requestId?: string, generationUid?: string | null, owner?: MobileMemoViewerOwner): GraduatedMemoDraft | undefined {
  return mobileDraftFlight.lookupGraduation(captureScope(assistantId, generationUid, owner).scopeKey, draftKey, requestId);
}
export function lookupSettledMobileMemoPatch(assistantId: string, memoId: string, fromVersion: number, generationUid?: string | null, owner?: MobileMemoViewerOwner): SettledMemoPatch | undefined {
  return mobileDraftFlight.resolveCausalPatch(captureScope(assistantId, generationUid, owner).scopeKey, memoId, fromVersion);
}
const savedSearchQueryByScope = new Map<string, string>();
export function getSavedMobileMemoSearchQuery(assistantId: string, generationUid?: string | null): string {
  return savedSearchQueryByScope.get(captureScope(assistantId, generationUid).scopeKey) ?? "";
}
export function setSavedMobileMemoSearchQuery(assistantId: string, query: string, generationUid?: string | null): void {
  const key = captureScope(assistantId, generationUid).scopeKey;
  if (query) savedSearchQueryByScope.set(key, query);
  else savedSearchQueryByScope.delete(key);
}
let pendingResumeMemoTarget: { scopeKey: string; assistantId: string; memoId: string } | null = null;
export function setPendingMobileMemoResume(assistantId: string, memoId?: string): void {
  pendingResumeMemoTarget = memoId ? { scopeKey: captureScope(assistantId).scopeKey, assistantId, memoId } : null;
}
export function consumePendingMobileMemoResume(assistantId: string): string | undefined {
  if (!pendingResumeMemoTarget) return undefined;
  const curScope = captureScope(assistantId).scopeKey;
  if (pendingResumeMemoTarget.assistantId !== assistantId || pendingResumeMemoTarget.scopeKey !== curScope) {
    pendingResumeMemoTarget = null;
    return undefined;
  }
  const id = pendingResumeMemoTarget.memoId;
  pendingResumeMemoTarget = null;
  return id;
}
export function registerMobileMemoGraphReturn(target: MobileMemoGraphReturnTarget): void {
  const { server, deviceId } = useSettings.getState();
  registerRawMemoGraphReturn({ ...target, scopeKey: target.scopeKey ?? makeBaseScopeKey(server, deviceId, target.assistantId) });
}
export function consumeExplicitMobileMemoGraphReturn(opts?: ConsumeMobileMemoGraphReturnOptions): MobileMemoGraphReturnTarget | null {
  const pending = peekPendingMobileMemoGraphReturn();
  const { server, deviceId } = useSettings.getState();
  const currentScopeKey = opts?.currentScopeKey ?? (pending ? makeBaseScopeKey(server, deviceId, pending.assistantId) : undefined);
  return consumeRawExplicitMemoGraphReturn({ ...opts, currentScopeKey });
}
export { cancelPendingMobileMemoGraphReturn, confirmMobileMemoGraphExplicitReturn, resolveMobileProjectSeatFingerprint, type MobileMemoGraphReturnTarget };

interface CapturedScope { server: string | null; deviceId: string | null; assistantId: string; generationUid?: string; scopeKey: string; }

let memoLoadSeq = 0;
let draftRevSeq = 0;
let requestCounter = 0;
let mutationSeq = 0;
const latestMutByKey = new Map<string, number>();
let demoMemos: AssistantMemoRecord[] = [];
let demoRev = 0;

function captureScope(assistantId: string, explicitGenerationUid?: string | null, owner?: MobileMemoViewerOwner): CapturedScope {
  const live = useSettings.getState();
  const server = owner ? owner.server : live.server;
  const deviceId = owner ? owner.deviceId : live.deviceId;
  const generationUid = assistantId !== "main"
    ? (explicitGenerationUid !== undefined ? (explicitGenerationUid?.trim() || undefined) : boundMobileGenByAssistant.get(assistantId))
    : undefined;
  return { server, deviceId, assistantId, ...(generationUid ? { generationUid } : {}), scopeKey: makeScopeKey(server, deviceId, assistantId, generationUid) };
}

function isSameViewer(captured: CapturedScope): boolean {
  const { server, deviceId } = useSettings.getState();
  return server === captured.server && deviceId === captured.deviceId;
}

function isActiveScope(captured: CapturedScope): boolean {
  return isSameViewer(captured) && useMobilePhoneMemos.getState().scopeKey === captured.scopeKey;
}

let draftCounter = 0;

function nextRequestId(): string {
  requestCounter += 1;
  return `m_memo_req_${Date.now().toString(36)}_${requestCounter}`;
}

/** Allocates a collision-free local draft key that survives cold restarts without overwriting prior offline drafts. */
export function allocateUniqueMobileMemoDraftKey(
  existing: Readonly<Record<string, unknown>>,
  graduated?: Readonly<Record<string, unknown>>,
): string {
  const taken = (k: string) => k in existing || Boolean(graduated && k in graduated);
  if (!taken("new")) return "new";
  const stamp = Date.now().toString(36);
  for (;;) {
    draftCounter += 1;
    const rand = Math.random().toString(36).slice(2, 6);
    const candidate = `new#${stamp}_${draftCounter}_${rand}`;
    if (!taken(candidate)) return candidate;
  }
}

function startMutation(scopeKey: string, key: string): number {
  const seq = ++mutationSeq;
  latestMutByKey.set(`${scopeKey}\0${key}`, seq);
  return seq;
}

function isLatestMutation(scopeKey: string, key: string, seq: number): boolean {
  return latestMutByKey.get(`${scopeKey}\0${key}`) === seq;
}

function mergeMonotonic(list: readonly AssistantMemoRecord[], incoming: AssistantMemoRecord): AssistantMemoRecord[] {
  const existing = list.find((m) => m.id === incoming.id);
  if (existing && existing.version > incoming.version) return list.slice();
  if (existing) return list.map((m) => (m.id === incoming.id ? incoming : m));
  return [incoming, ...list];
}

async function readScopedDrafts(scope: CapturedScope): Promise<Record<string, MobileUnsyncedMemoDraft>> {
  if (isActiveScope(scope)) return useMobilePhoneMemos.getState().unsyncedDrafts;
  return readPersistedDrafts(scope.scopeKey);
}

async function upsertScopedDraft(
  scope: CapturedScope,
  draft: Omit<MobileUnsyncedMemoDraft, "assistantId" | "updatedAt" | "draftRev" | "persistedLocally">,
  opts?: { expectedRev?: number },
): Promise<{ draft: MobileUnsyncedMemoDraft; persisted: boolean }> {
  const base = await readScopedDrafts(scope);
  const existing = base[draft.targetId];
  if (opts?.expectedRev !== undefined && existing && (existing.draftRev ?? 0) > opts.expectedRev) {
    return { draft: existing, persisted: existing.persistedLocally !== false };
  }
  draftRevSeq = Math.max(draftRevSeq, existing?.draftRev ?? 0) + 1;
  const entry: MobileUnsyncedMemoDraft = {
    ...draft,
    assistantId: scope.assistantId,
    requestId: draft.requestId ?? existing?.requestId,
    submittedContent: draft.submittedContent ?? existing?.submittedContent,
    submittedPinned: draft.submittedPinned ?? existing?.submittedPinned,
    submittedAiRef: draft.submittedAiRef ?? existing?.submittedAiRef,
    expectedVersion: draft.expectedVersion ?? existing?.expectedVersion,
    draftRev: draftRevSeq,
    persistedLocally: true,
    updatedAt: Date.now(),
  };
  const next = { ...base, [draft.targetId]: entry };
  const persisted = await writePersistedDrafts(scope.scopeKey, next);
  const finalEntry: MobileUnsyncedMemoDraft = persisted
    ? entry
    : {
        ...entry,
        persistedLocally: false,
        error: `${draft.error.replace(/，?已保本地草稿/g, "")}（本地存储空间不足，刷新页面将丢失，请立即复制备份）`,
      };
  const finalMap = { ...base, [draft.targetId]: finalEntry };
  if (isActiveScope(scope)) useMobilePhoneMemos.setState({ unsyncedDrafts: finalMap });
  return { draft: finalEntry, persisted };
}

async function clearScopedDraft(scope: CapturedScope, targetId: string, expectedRev?: number): Promise<void> {
  const base = await readScopedDrafts(scope);
  const existing = base[targetId];
  if (!existing) return;
  if (expectedRev !== undefined && (existing.draftRev ?? 0) > expectedRev) return;
  const next = { ...base };
  delete next[targetId];
  await writePersistedDrafts(scope.scopeKey, next);
  if (isActiveScope(scope)) useMobilePhoneMemos.setState({ unsyncedDrafts: next });
}

async function resolveAuthToken(): Promise<string | null> {
  try {
    const mod = await import("./auth");
    return await mod.loadToken();
  } catch {
    return null;
  }
}

async function memoRequest<T>(
  server: string,
  path: string,
  init: { method?: string; body?: unknown; fetchImpl?: typeof fetch } = {},
): Promise<T> {
  const token = await resolveAuthToken();
  const fn = init.fetchImpl ?? fetch;
  const res = await fn(`${server}${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as unknown;
  if (!res.ok) throw extractMobileMemoHttpError(res.status, data);
  return data as T;
}

export function resetMobilePhoneMemos(assistantId = "main"): void {
  memoLoadSeq += 1;
  boundMobileGenByAssistant.clear();
  const scope = captureScope(assistantId);
  trustedMobileMemoCacheByScope.clear();
  mobileDraftFlight.clearScope(scope.scopeKey);
  savedSearchQueryByScope.delete(scope.scopeKey);
  useMobilePhoneMemos.setState({ ...INITIAL_STATE, viewerServer: scope.server, viewerDeviceId: scope.deviceId, scopeKey: scope.scopeKey, assistantId });
  void readPersistedDrafts(scope.scopeKey).then((drafts) => {
    if (isActiveScope(scope)) useMobilePhoneMemos.setState({ unsyncedDrafts: drafts });
  });
}

export async function saveMobileUnsyncedMemoDraft(
  assistantId: string,
  draft: Omit<MobileUnsyncedMemoDraft, "assistantId" | "updatedAt" | "draftRev" | "persistedLocally">,
  generationUid?: string | null,
  owner?: MobileMemoViewerOwner,
): Promise<boolean> {
  const scope = captureScope(assistantId, generationUid, owner);
  const res = await upsertScopedDraft(scope, draft);
  return res.persisted;
}

export async function clearMobileUnsyncedMemoDraft(assistantId: string, targetId: string, expectedRev?: number, generationUid?: string | null, owner?: MobileMemoViewerOwner): Promise<void> {
  const scope = captureScope(assistantId, generationUid, owner);
  await clearScopedDraft(scope, targetId, expectedRev);
}

export async function loadMobilePhoneMemos(
  assistantId: string,
  opts?: { silent?: boolean; fetchImpl?: typeof fetch; generationUid?: string | null },
): Promise<AssistantMemoRecord[] | null> {
  const scope = captureScope(assistantId, opts?.generationUid);
  const seq = ++memoLoadSeq;
  const prev = useMobilePhoneMemos.getState();
  const switched = prev.scopeKey !== scope.scopeKey;
  if (switched) {
    const persisted = await readPersistedDrafts(scope.scopeKey);
    if (seq !== memoLoadSeq || !isSameViewer(scope)) return null;
    const cached = trustedMobileMemoCacheByScope.get(scope.scopeKey);
    useMobilePhoneMemos.setState({
      ...INITIAL_STATE, viewerServer: scope.server, viewerDeviceId: scope.deviceId, scopeKey: scope.scopeKey, assistantId,
      memos: cached?.memos ?? [], revision: cached?.revision ?? 0, loaded: Boolean(cached), loading: !opts?.silent,
      unsyncedDrafts: persisted, graduatedDrafts: mobileDraftFlight.graduatedForScope(scope.scopeKey), settledPatches: mobileDraftFlight.settledPatchesForScope(scope.scopeKey),
    });
  } else if (!opts?.silent) {
    useMobilePhoneMemos.setState({ loading: true, error: null, errorKind: null });
  }
  if (!scope.server) {
    if (isActiveScope(scope) && seq === memoLoadSeq) useMobilePhoneMemos.setState((cur) => ({ ...cur, loading: false, error: "尚未连接服务器，本地草稿已保留", errorKind: "offline" }));
    return null;
  }
  if (isMockServer(scope.server)) {
    const list = (await readPersistedDemoMemos(scope.scopeKey)).filter((m) => m.assistantId === assistantId);
    if (!isActiveScope(scope) || seq !== memoLoadSeq) return null;
    demoMemos = list;
    trustedMobileMemoCacheByScope.set(scope.scopeKey, { memos: list, revision: demoRev });
    useMobilePhoneMemos.setState({ memos: list, revision: demoRev, loaded: true, loading: false, error: null, errorKind: null });
    return list;
  }
  try {
    const qs = new URLSearchParams({ assistantId, includeDeleted: "1", ...(scope.generationUid ? { generationUid: scope.generationUid } : {}) });
    const rawRes = await memoRequest<unknown>(scope.server, `/v1/assistant/memos?${qs.toString()}`, { fetchImpl: opts?.fetchImpl });
    const res = assertValidMobileMemoListResponse(rawRes);
    if (!isActiveScope(scope) || seq !== memoLoadSeq) return null;
    const memos = res.memos;
    const nextRev = typeof res.revision === "number" ? res.revision : 0;
    useMobilePhoneMemos.setState((cur) => {
      if (cur.scopeKey !== scope.scopeKey) return cur;
      if (cur.loaded && nextRev < cur.revision) return { ...cur, loading: false };
      const rev = Math.max(cur.revision, nextRev);
      trustedMobileMemoCacheByScope.set(scope.scopeKey, { memos, revision: rev });
      return { ...cur, memos, revision: rev, loaded: true, loading: false, error: null, errorKind: null };
    });
    return memos;
  } catch (err) {
    if (!isActiveScope(scope) || seq !== memoLoadSeq) return null;
    const classified = classifyMobileMemoSyncError(err, "load");
    useMobilePhoneMemos.setState((cur) => (cur.scopeKey === scope.scopeKey ? { ...cur, loading: false, error: classified.message, errorKind: classified.kind } : cur));
    return null;
  }
}

export async function createMobilePhoneMemo(
  assistantId: string,
  input: { content: string; pinned?: boolean; aiReferenceEnabled?: boolean; aiScope?: AssistantMemoAiScope; draftKey?: string; preserveErrorKind?: MobileMemoSyncErrorKind; generationUid?: string | null; owner?: MobileMemoViewerOwner; fetchImpl?: typeof fetch },
): Promise<MobileCreateMemoResult> {
  const check = validateAssistantMemoContent(input.content);
  if (!check.ok) return { ok: false, error: check.message };
  const scope = captureScope(assistantId, input.generationUid, input.owner);
  const draftKey = input.draftKey ?? "new";
  const wantPinned = Boolean(input.pinned);
  const wantAiRef = input.aiReferenceEnabled === true;

  // 1) Coalesce or graduate against an already in-flight POST for this exact draftKey.
  const inFlight = mobileDraftFlight.findInFlight(scope.scopeKey, draftKey);
  if (inFlight) {
    if (inFlight.content === check.content && inFlight.pinned === wantPinned && inFlight.aiRef === wantAiRef) return inFlight.promise;
    const first = await inFlight.promise;
    if (first.ok) return updateMobilePhoneMemo(assistantId, first.memo.id, { content: check.content, pinned: wantPinned, aiReferenceEnabled: wantAiRef, expectedVersion: first.memo.version, generationUid: input.generationUid, owner: input.owner, fetchImpl: input.fetchImpl });
  }

  const runCreate = (async (): Promise<MobileCreateMemoResult> => {
  const existingDraft = (await readScopedDrafts(scope))[draftKey];
  const requestId = existingDraft?.requestId ?? nextRequestId();

  // 2) If this exact draftKey/requestId already graduated to a server memo, NEVER POST a second copy.
  const graduated = mobileDraftFlight.lookupGraduation(scope.scopeKey, draftKey, existingDraft?.requestId);
  if (graduated) {
    if (graduated.syncedContent === check.content && graduated.syncedPinned === wantPinned && graduated.syncedAiRef === wantAiRef) return { ok: true, memo: graduated.memo };
    return updateMobilePhoneMemo(assistantId, graduated.memoId, { content: check.content, pinned: wantPinned, aiReferenceEnabled: wantAiRef, expectedVersion: graduated.version, generationUid: input.generationUid, owner: input.owner, fetchImpl: input.fetchImpl });
  }

  const priorSubmittedContent = existingDraft?.submittedContent;
  const priorSubmittedPinned = existingDraft?.submittedPinned;
  const priorSubmittedAiRef = existingDraft?.submittedAiRef;
  const liveGen = scope.assistantId !== "main" ? boundMobileGenByAssistant.get(scope.assistantId) : undefined;
  const viewerChanged = !isSameViewer(scope);
  const genChanged = scope.assistantId !== "main" && Boolean(scope.generationUid) && Boolean(liveGen) && liveGen !== scope.generationUid;
  if (!scope.server || viewerChanged || genChanged) {
    const errText = !scope.server ? "离线暂未同步" : viewerChanged ? "账号或设备已切换，内容已保留在原身份本地草稿中" : "原专项助理已变更，内容已保留在原代次本地草稿中";
    const saved = await upsertScopedDraft(scope, { targetId: draftKey, content: check.content, pinned: input.pinned, aiReferenceEnabled: input.aiReferenceEnabled, requestId, error: errText, ...(input.preserveErrorKind ? { errorKind: input.preserveErrorKind } : {}) });
    return { ok: false, error: saved.persisted ? (!scope.server ? "离线暂未同步，内容已安全保存在本地草稿" : errText) : saved.draft.error };
  }
  const mutSeq = startMutation(scope.scopeKey, draftKey);
  const pre = await upsertScopedDraft(scope, {
    targetId: draftKey, content: check.content, pinned: input.pinned, aiReferenceEnabled: input.aiReferenceEnabled, requestId,
    submittedContent: priorSubmittedContent ?? check.content, submittedPinned: priorSubmittedPinned ?? wantPinned, submittedAiRef: priorSubmittedAiRef ?? wantAiRef,
    stageOnly: true, error: "正在同步…", ...(input.preserveErrorKind ? { errorKind: input.preserveErrorKind } : {}),
  });
  const sentRev = pre.draft.draftRev!;
  if (isMockServer(scope.server!)) {
    const now = Date.now();
    const memo: AssistantMemoRecord = { id: `demo_m_memo_${now.toString(36)}`, assistantId, content: check.content, title: deriveMemoTitleAndExcerpt(check.content).title, pinned: wantPinned, aiReferenceEnabled: wantAiRef, aiScope: input.aiScope ?? "assistant", version: 1, previousVersions: [], createdAt: now, updatedAt: now, deletedAt: null };
    if (!(await writePersistedDemoMemos(scope.scopeKey, [memo, ...(await readPersistedDemoMemos(scope.scopeKey))]))) return { ok: false, error: "演示模式本地存储不可用，未完成持久保存，请先复制备份" };
    demoRev += 1;
    await clearScopedDraft(scope, draftKey, sentRev);
    mobileDraftFlight.recordGraduation(scope.scopeKey, draftKey, requestId, memo);
    if (isActiveScope(scope)) useMobilePhoneMemos.setState((cur) => ({ ...cur, memos: mergeMonotonic(cur.memos, memo), revision: demoRev, loaded: true, error: null, graduatedDrafts: mobileDraftFlight.graduatedForScope(scope.scopeKey) }));
    return { ok: true, memo };
  }
  try {
    const res = assertValidMobileMemoMutationResponse(await memoRequest<unknown>(scope.server!, "/v1/assistant/memos", {
      body: { assistantId, ...(scope.generationUid ? { assistantGenerationUid: scope.generationUid } : {}), requestId, content: check.content, pinned: wantPinned, aiReferenceEnabled: wantAiRef, ...(input.aiScope ? { aiScope: input.aiScope } : {}) },
      fetchImpl: input.fetchImpl,
    }));
    const serverMemo = res.memo;
    const fieldsMatch =
      serverMemo.deletedAt == null &&
      serverMemo.content === check.content &&
      serverMemo.pinned === wantPinned &&
      serverMemo.aiReferenceEnabled === wantAiRef;

    let finalMemo = serverMemo;
    let finalRevision = res.revision;

    if (!fieldsMatch) {
      const isUntouchedOriginal =
        serverMemo.deletedAt == null &&
        serverMemo.version === 1 &&
        priorSubmittedContent !== undefined &&
        serverMemo.content === priorSubmittedContent &&
        serverMemo.pinned === (priorSubmittedPinned ?? false) &&
        serverMemo.aiReferenceEnabled === (priorSubmittedAiRef ?? false);

      if (isUntouchedOriginal) {
        try {
          const patched = assertValidMobileMemoMutationResponse(await memoRequest<unknown>(
            scope.server!,
            `/v1/assistant/memos/${encodeURIComponent(serverMemo.id)}`,
            { method: "PATCH", body: { content: check.content, pinned: wantPinned, aiReferenceEnabled: wantAiRef, expectedVersion: serverMemo.version, ...(scope.generationUid ? { expectedGenerationUid: scope.generationUid } : {}) }, fetchImpl: input.fetchImpl },
          ));
          finalMemo = patched.memo;
          finalRevision = patched.revision;
        } catch (patchErr) {
          const classified = classifyMobileMemoSyncError(patchErr, "update");
          const errMsg = classified.message;
          const curDrafts = await readScopedDrafts(scope);
          const nextMap = { ...curDrafts };
          delete nextMap[draftKey];
          draftRevSeq = Math.max(draftRevSeq, nextMap[serverMemo.id]?.draftRev ?? 0) + 1;
          nextMap[serverMemo.id] = { targetId: serverMemo.id, assistantId: scope.assistantId, content: check.content, pinned: wantPinned, aiReferenceEnabled: wantAiRef, expectedVersion: serverMemo.version, draftRev: draftRevSeq, persistedLocally: true, stageOnly: false, error: errMsg, errorKind: classified.kind, updatedAt: Date.now() };
          await writePersistedDrafts(scope.scopeKey, nextMap);
          mobileDraftFlight.recordGraduation(scope.scopeKey, draftKey, requestId, serverMemo);
          if (isActiveScope(scope)) {
            memoLoadSeq += 1;
            useMobilePhoneMemos.setState((cur) => ({ ...cur, memos: mergeMonotonic(cur.memos, serverMemo), revision: Math.max(cur.revision, res.revision ?? cur.revision), loaded: true, unsyncedDrafts: nextMap, graduatedDrafts: mobileDraftFlight.graduatedForScope(scope.scopeKey) }));
          }
          return { ok: false, error: errMsg, migratedTargetId: serverMemo.id };
        }
      } else {
        const conflictTargetId = serverMemo.deletedAt != null ? `backup:${serverMemo.id}` : serverMemo.id;
        const conflictMsg = serverMemo.deletedAt != null
          ? "原备忘录已在另一端删除，已保留你的新修改在本地草稿中，不会自动复活"
          : "原备忘录已在另一端修改，已保留你的新修改在本地草稿中，请核对后再决定是否更新";
        const curDrafts = await readScopedDrafts(scope);
        const nextMap = { ...curDrafts };
        delete nextMap[draftKey];
        draftRevSeq = Math.max(draftRevSeq, nextMap[conflictTargetId]?.draftRev ?? 0) + 1;
        nextMap[conflictTargetId] = { targetId: conflictTargetId, assistantId: scope.assistantId, content: check.content, pinned: wantPinned, aiReferenceEnabled: wantAiRef, expectedVersion: 1, draftRev: draftRevSeq, persistedLocally: true, stageOnly: false, error: conflictMsg, updatedAt: Date.now() };
        await writePersistedDrafts(scope.scopeKey, nextMap);
        mobileDraftFlight.recordGraduation(scope.scopeKey, draftKey, requestId, serverMemo);
        if (isActiveScope(scope)) {
          memoLoadSeq += 1;
          useMobilePhoneMemos.setState((cur) => ({ ...cur, memos: mergeMonotonic(cur.memos, serverMemo), revision: Math.max(cur.revision, res.revision ?? cur.revision), loaded: true, unsyncedDrafts: nextMap, graduatedDrafts: mobileDraftFlight.graduatedForScope(scope.scopeKey) }));
        }
        return { ok: false, error: conflictMsg, migratedTargetId: conflictTargetId };
      }
    }

    mobileDraftFlight.recordGraduation(scope.scopeKey, draftKey, requestId, finalMemo);
    const latestDrafts = await readScopedDrafts(scope);
    const inFlightEdit = latestDrafts[draftKey];
    const editedDuringFlight = Boolean(
      inFlightEdit &&
      (inFlightEdit.draftRev ?? 0) > sentRev &&
      (inFlightEdit.content !== check.content || Boolean(inFlightEdit.pinned) !== wantPinned || Boolean(inFlightEdit.aiReferenceEnabled) !== wantAiRef),
    );
    if (editedDuringFlight && inFlightEdit) {
      const nextMap = { ...latestDrafts }; delete nextMap[draftKey];
      draftRevSeq = Math.max(draftRevSeq, nextMap[finalMemo.id]?.draftRev ?? 0) + 1;
      nextMap[finalMemo.id] = { ...inFlightEdit, targetId: finalMemo.id, expectedVersion: finalMemo.version, requestId: undefined, submittedContent: undefined, submittedPinned: undefined, submittedAiRef: undefined, errorKind: undefined, draftRev: draftRevSeq, stageOnly: false, error: "有未保存的新修改，请重新同步", updatedAt: Date.now() };
      await writePersistedDrafts(scope.scopeKey, nextMap);
      if (isActiveScope(scope)) useMobilePhoneMemos.setState({ unsyncedDrafts: nextMap });
    } else { await clearScopedDraft(scope, draftKey); }
    if (!isActiveScope(scope)) return { ok: true, memo: finalMemo };
    memoLoadSeq += 1;
    useMobilePhoneMemos.setState((cur) => {
      const memos = mergeMonotonic(cur.memos, finalMemo);
      const rev = Math.max(cur.revision, finalRevision ?? cur.revision);
      trustedMobileMemoCacheByScope.set(scope.scopeKey, { memos, revision: rev });
      return { ...cur, memos, revision: rev, loaded: true, error: null, errorKind: null, graduatedDrafts: mobileDraftFlight.graduatedForScope(scope.scopeKey) };
    });
    return { ok: true, memo: finalMemo };
  } catch (err) {
    const msg = classifyMobileMemoSyncError(err, "create").message;
    if (isLatestMutation(scope.scopeKey, draftKey, mutSeq)) {
      const saved = await upsertScopedDraft(scope, { targetId: draftKey, content: check.content, pinned: input.pinned, aiReferenceEnabled: input.aiReferenceEnabled, requestId, stageOnly: false, error: msg, ...(input.preserveErrorKind ? { errorKind: input.preserveErrorKind } : {}) }, { expectedRev: sentRev });
      return { ok: false, error: saved.persisted ? msg : saved.draft.error };
    }
    return { ok: false, error: msg };
  }
  })();
  mobileDraftFlight.setInFlight(scope.scopeKey, draftKey, { requestId: "", content: check.content, pinned: wantPinned, aiRef: wantAiRef, promise: runCreate });
  try {
    return await runCreate;
  } finally {
    mobileDraftFlight.clearInFlight(scope.scopeKey, draftKey, runCreate);
  }
}

const pendingNewDeletes = new Map<string, Promise<{ ok: boolean; deleted?: boolean; error?: string; memo?: AssistantMemoRecord; migratedTargetId?: string }>>();

/** Safely deletes a new draft: awaits in-flight POST and ONLY issues DELETE when THIS client's own create is confirmed unconflicted. */
export async function cancelOrDeleteNewMobilePhoneMemo(assistantId: string, draftKey: string, fetchImpl?: typeof fetch): Promise<{ ok: boolean; deleted?: boolean; error?: string; memo?: AssistantMemoRecord; migratedTargetId?: string }> {
  const scope = captureScope(assistantId);
  const flightKey = `${scope.scopeKey}\0${draftKey}`;
  const existing = pendingNewDeletes.get(flightKey);
  if (existing) return existing;
  const task = (async () => {
    const inFlight = mobileDraftFlight.findInFlight(scope.scopeKey, draftKey);
    if (inFlight) {
      const created = await inFlight.promise;
      if (!created.ok) return { ok: false, error: created.migratedTargetId ? "云端内容与本地草稿不一致，已保留本地草稿，请先核对后再删除" : "创建结果尚未确认，已保留本地草稿，请核对后再删除", ...(created.migratedTargetId ? { migratedTargetId: created.migratedTargetId } : {}) };
      if (!isSameViewer(scope)) return { ok: false, error: "账号或设备已切换，已取消删除" };
      if (created.memo.content !== inFlight.content || created.memo.pinned !== inFlight.pinned || created.memo.aiReferenceEnabled !== inFlight.aiRef) return { ok: false, error: "云端内容已变化，已保留记录，请先核对后再删除", memo: created.memo };
      const del = await deleteMobilePhoneMemo(assistantId, created.memo.id, false, created.memo.version, fetchImpl);
      return del.ok ? { ok: true, deleted: true } : { ok: false, error: del.error || "删除失败", memo: created.memo };
    }
    const existingDraft = (await readScopedDrafts(scope))[draftKey];
    const grad = mobileDraftFlight.lookupGraduation(scope.scopeKey, draftKey, existingDraft?.requestId);
    if (grad) {
      if (existingDraft && (existingDraft.content !== grad.syncedContent || Boolean(existingDraft.pinned) !== grad.syncedPinned || Boolean(existingDraft.aiReferenceEnabled) !== grad.syncedAiRef)) return { ok: false, error: "云端内容与本地草稿不一致，已保留草稿，请先核对后再删除", memo: grad.memo };
      const del = await deleteMobilePhoneMemo(assistantId, grad.memoId, false, grad.version, fetchImpl);
      return del.ok ? { ok: true, deleted: true } : { ok: false, error: del.error || "删除失败", memo: grad.memo };
    }
    if (existingDraft?.submittedContent !== undefined) return { ok: false, error: "上次提交未收到回执，云端可能已保存，已保留本地草稿，请刷新或核对后再删除" };
    await clearScopedDraft(scope, draftKey);
    return { ok: true, deleted: false };
  })();
  pendingNewDeletes.set(flightKey, task);
  try { return await task; } finally { if (pendingNewDeletes.get(flightKey) === task) pendingNewDeletes.delete(flightKey); }
}

export async function updateMobilePhoneMemo(assistantId: string, id: string, patch: { content?: string; pinned?: boolean; aiReferenceEnabled?: boolean; aiScope?: AssistantMemoAiScope; expectedVersion?: number; generationUid?: string | null; owner?: MobileMemoViewerOwner; fetchImpl?: typeof fetch }): Promise<MobilePatchMemoResult> {
  const hasContent = patch.content !== undefined;
  if (hasContent) { const check = validateAssistantMemoContent(patch.content!); if (!check.ok) return { ok: false, error: check.message }; }
  const scope = captureScope(assistantId, patch.generationUid, patch.owner);
  if (typeof patch.expectedVersion === "number") {
    const inFlight = mobileDraftFlight.findInFlightPatch(scope.scopeKey, id);
    if (inFlight && inFlight.expectedVersion === patch.expectedVersion) {
      if (inFlight.content === patch.content && inFlight.pinned === patch.pinned && inFlight.aiRef === patch.aiReferenceEnabled) return inFlight.promise;
      const first = await inFlight.promise;
      if (first.ok) return updateMobilePhoneMemo(assistantId, id, { ...patch, expectedVersion: first.memo.version });
    }
    const settled = mobileDraftFlight.resolveCausalPatch(scope.scopeKey, id, patch.expectedVersion);
    if (settled) {
      if ((patch.content === undefined || patch.content === settled.syncedContent) && (patch.pinned === undefined || patch.pinned === settled.syncedPinned) && (patch.aiReferenceEnabled === undefined || patch.aiReferenceEnabled === settled.syncedAiRef)) return { ok: true, memo: settled.memo };
      patch = { ...patch, expectedVersion: settled.toVersion };
    }
  }

  const effectiveExpectedVersion = patch.expectedVersion;
  const liveGen = scope.assistantId !== "main" ? boundMobileGenByAssistant.get(scope.assistantId) : undefined;
  const viewerChanged = !isSameViewer(scope);
  const genChanged = scope.assistantId !== "main" && Boolean(scope.generationUid) && Boolean(liveGen) && liveGen !== scope.generationUid;
  if (!scope.server || viewerChanged || genChanged) {
    const errText = !scope.server ? "离线暂未同步" : viewerChanged ? "账号或设备已切换，修改已保留在原身份本地草稿中" : "原专项助理已变更，修改已保留在原代次本地草稿中";
    if (hasContent) {
      const saved = await upsertScopedDraft(scope, { targetId: id, content: patch.content!, pinned: patch.pinned, aiReferenceEnabled: patch.aiReferenceEnabled, expectedVersion: effectiveExpectedVersion, error: errText });
      return { ok: false, error: saved.persisted ? (!scope.server ? "离线暂未同步，修改已保存在本地草稿" : errText) : saved.draft.error };
    }
    return { ok: false, error: errText };
  }

  const runPatch = (async (): Promise<MobilePatchMemoResult> => {
    const mutSeq = startMutation(scope.scopeKey, id);
    let sentRev: number | undefined;
    if (hasContent) {
      const pre = await upsertScopedDraft(scope, { targetId: id, content: patch.content!, pinned: patch.pinned, aiReferenceEnabled: patch.aiReferenceEnabled, expectedVersion: effectiveExpectedVersion, stageOnly: true, error: "正在同步…" });
      sentRev = pre.draft.draftRev!;
    }
    const { fetchImpl, generationUid: _gen, owner: _owner, ...body } = patch;
    if (isMockServer(scope.server!)) {
      const list = await readPersistedDemoMemos(scope.scopeKey);
      const cur = list.find((m) => m.id === id);
      const demoErr = validateMobileDemoMemoMutation(cur, "update", effectiveExpectedVersion);
      if (demoErr || !cur) {
        const err = demoErr || "未找到这条备忘录";
        if (hasContent) await upsertScopedDraft(scope, { targetId: id, content: patch.content!, pinned: patch.pinned, aiReferenceEnabled: patch.aiReferenceEnabled, expectedVersion: effectiveExpectedVersion, stageOnly: false, error: err }, { expectedRev: sentRev });
        if (isActiveScope(scope)) useMobilePhoneMemos.setState((st) => ({ ...st, memos: list.filter((m) => m.assistantId === assistantId), revision: Math.max(st.revision, ...list.map((m) => m.version)) }));
        return { ok: false, error: err };
      }
      const nextContent = body.content ?? cur.content;
      const prev = hasContent && body.content !== cur.content ? [...cur.previousVersions, { version: cur.version, content: cur.content, savedAt: cur.updatedAt }] : cur.previousVersions;
      const updated: AssistantMemoRecord = { ...cur, content: nextContent, title: deriveMemoTitleAndExcerpt(nextContent).title, pinned: body.pinned ?? cur.pinned, aiReferenceEnabled: body.aiReferenceEnabled ?? cur.aiReferenceEnabled, version: cur.version + 1, previousVersions: prev, updatedAt: Date.now() };
      if (!(await writePersistedDemoMemos(scope.scopeKey, list.map((m) => (m.id === id ? updated : m))))) return { ok: false, error: "演示模式本地存储不可用，修改未完成持久保存" };
      demoRev = Math.max(demoRev + 1, updated.version);
      if (hasContent) await clearScopedDraft(scope, id, sentRev);
      if (typeof effectiveExpectedVersion === "number" && updated.version > effectiveExpectedVersion) {
        mobileDraftFlight.recordPatchSettlement(scope.scopeKey, id, effectiveExpectedVersion, updated);
      }
      if (isActiveScope(scope)) useMobilePhoneMemos.setState((st) => ({ ...st, memos: mergeMonotonic(st.memos, updated), revision: demoRev, settledPatches: mobileDraftFlight.settledPatchesForScope(scope.scopeKey) }));
      return { ok: true, memo: updated };
    }
    try {
      const res = assertValidMobileMemoMutationResponse(await memoRequest<unknown>(scope.server!, `/v1/assistant/memos/${encodeURIComponent(id)}`, { method: "PATCH", body: scope.generationUid ? { ...body, expectedGenerationUid: scope.generationUid } : body, fetchImpl }));
      if (hasContent) {
        const latestDrafts = await readScopedDrafts(scope);
        const curD = latestDrafts[id];
        if (curD && sentRev !== undefined && (curD.draftRev ?? 0) > sentRev) {
          const nextMap = { ...latestDrafts, [id]: { ...curD, expectedVersion: res.memo.version, updatedAt: Date.now() } };
          await writePersistedDrafts(scope.scopeKey, nextMap);
          if (isActiveScope(scope)) useMobilePhoneMemos.setState({ unsyncedDrafts: nextMap });
        } else {
          await clearScopedDraft(scope, id, sentRev);
        }
      }
      mobileDraftFlight.syncGraduatedMemo(scope.scopeKey, res.memo);
      if (typeof effectiveExpectedVersion === "number" && res.memo.version > effectiveExpectedVersion) {
        mobileDraftFlight.recordPatchSettlement(scope.scopeKey, id, effectiveExpectedVersion, res.memo);
      }
      if (!isActiveScope(scope)) return { ok: true, memo: res.memo };
      memoLoadSeq += 1;
      useMobilePhoneMemos.setState((cur) => {
        const memos = mergeMonotonic(cur.memos, res.memo);
        const rev = Math.max(cur.revision, res.revision ?? cur.revision);
        trustedMobileMemoCacheByScope.set(scope.scopeKey, { memos, revision: rev });
        return { ...cur, memos, revision: rev, error: null, errorKind: null, graduatedDrafts: mobileDraftFlight.graduatedForScope(scope.scopeKey), settledPatches: mobileDraftFlight.settledPatchesForScope(scope.scopeKey) };
      });
      return { ok: true, memo: res.memo };
    } catch (err) {
      const classified = classifyMobileMemoSyncError(err, "update");
      const msg = classified.message;
      if (classified.kind === "not_found" && isActiveScope(scope)) {
        useMobilePhoneMemos.setState((cur) => { const memos = cur.memos.filter((m) => m.id !== id); trustedMobileMemoCacheByScope.set(scope.scopeKey, { memos, revision: cur.revision }); return { ...cur, memos }; });
      }
      if (hasContent && isLatestMutation(scope.scopeKey, id, mutSeq)) {
        const saved = await upsertScopedDraft(scope, { targetId: id, content: patch.content!, pinned: patch.pinned, aiReferenceEnabled: patch.aiReferenceEnabled, expectedVersion: effectiveExpectedVersion, stageOnly: false, error: msg, errorKind: classified.kind }, { expectedRev: sentRev });
        return { ok: false, error: saved.persisted ? msg : saved.draft.error, errorKind: classified.kind };
      }
      return { ok: false, error: msg, errorKind: classified.kind };
    }
  })();

  if (typeof effectiveExpectedVersion === "number") {
    mobileDraftFlight.setInFlightPatch(scope.scopeKey, id, {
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
    mobileDraftFlight.clearInFlightPatch(scope.scopeKey, id, runPatch);
  }
}

export async function restoreMobilePhoneMemoVersion(assistantId: string, id: string, version: number, expectedVersion?: number, fetchImpl?: typeof fetch): Promise<{ ok: true; memo: AssistantMemoRecord } | { ok: false; error: string }> {
  const scope = captureScope(assistantId);
  if (!scope.server) return { ok: false, error: "离线无法恢复历史版本" };
  startMutation(scope.scopeKey, id);
  if (isMockServer(scope.server)) {
    const list = await readPersistedDemoMemos(scope.scopeKey);
    const cur = list.find((m) => m.id === id);
    const demoErr = validateMobileDemoMemoMutation(cur, "restore_version", expectedVersion);
    if (demoErr || !cur) {
      if (isActiveScope(scope)) useMobilePhoneMemos.setState((st) => ({ ...st, memos: list.filter((m) => m.assistantId === assistantId), revision: Math.max(st.revision, ...list.map((m) => m.version)) }));
      return { ok: false, error: demoErr || "未找到该历史版本" };
    }
    const snap = cur.previousVersions.find((v) => v.version === version);
    if (!snap) return { ok: false, error: "未找到该历史版本" };
    return updateMobilePhoneMemo(assistantId, id, { content: snap.content, expectedVersion: expectedVersion ?? cur.version, fetchImpl });
  }
  try {
    const res = assertValidMobileMemoMutationResponse(await memoRequest<unknown>(scope.server, `/v1/assistant/memos/${encodeURIComponent(id)}/restore-version`, { body: { version, ...(expectedVersion !== undefined ? { expectedVersion } : {}), ...(scope.generationUid ? { expectedGenerationUid: scope.generationUid } : {}) }, fetchImpl }));
    await clearScopedDraft(scope, id);
    if (isActiveScope(scope)) {
      memoLoadSeq += 1;
      useMobilePhoneMemos.setState((cur) => {
        const memos = mergeMonotonic(cur.memos, res.memo);
        const rev = Math.max(cur.revision, res.revision ?? cur.revision);
        trustedMobileMemoCacheByScope.set(scope.scopeKey, { memos, revision: rev });
        return { ...cur, memos, revision: rev };
      });
    }
    return { ok: true, memo: res.memo };
  } catch (err) {
    return { ok: false, error: classifyMobileMemoSyncError(err, "restore").message };
  }
}

export async function deleteMobilePhoneMemo(assistantId: string, id: string, permanent = false, expectedVersion?: number, fetchImpl?: typeof fetch): Promise<{ ok: boolean; error?: string }> {
  const scope = captureScope(assistantId);
  if (!scope.server) return { ok: false, error: "离线无法删除云端备忘录" };
  startMutation(scope.scopeKey, id);
  if (isMockServer(scope.server)) {
    const curList = await readPersistedDemoMemos(scope.scopeKey);
    const cur = curList.find((m) => m.id === id);
    const demoErr = validateMobileDemoMemoMutation(cur, permanent ? "purge" : "soft_delete", expectedVersion);
    if (demoErr || !cur) {
      if (isActiveScope(scope)) useMobilePhoneMemos.setState((st) => ({ ...st, memos: curList.filter((m) => m.assistantId === assistantId), revision: Math.max(st.revision, ...curList.map((m) => m.version)) }));
      return { ok: false, error: demoErr || "未能确认删除结果，请核对最新列表" };
    }
    const next = permanent ? curList.filter((m) => m.id !== id) : curList.map((m) => (m.id === id ? { ...m, deletedAt: Date.now(), version: m.version + 1 } : m));
    if (!(await writePersistedDemoMemos(scope.scopeKey, next))) return { ok: false, error: "演示模式本地存储不可用，删除未完成保存" };
    demoRev = Math.max(demoRev + 1, cur.version + 1);
    if (isActiveScope(scope)) { const scoped = next.filter((m) => m.assistantId === assistantId); trustedMobileMemoCacheByScope.set(scope.scopeKey, { memos: scoped, revision: demoRev }); useMobilePhoneMemos.setState({ memos: scoped, revision: demoRev }); }
    return { ok: true };
  }
  try {
    const qs = new URLSearchParams();
    if (permanent) qs.set("permanent", "1");
    if (expectedVersion !== undefined) qs.set("expectedVersion", String(expectedVersion));
    if (scope.generationUid) qs.set("generationUid", scope.generationUid);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await memoRequest<{ ok?: boolean; memo?: AssistantMemoRecord; revision: number }>(scope.server, `/v1/assistant/memos/${encodeURIComponent(id)}${suffix}`, { method: "DELETE", fetchImpl });
    if (!res || typeof res !== "object" || res.ok === false) throw createInvalidMobileMemoPayloadError();
    await clearScopedDraft(scope, id);
    if (isActiveScope(scope)) { memoLoadSeq += 1; useMobilePhoneMemos.setState((cur) => { const memos = permanent || !res.memo ? cur.memos.filter((m) => m.id !== id) : mergeMonotonic(cur.memos, res.memo); const rev = Math.max(cur.revision, res.revision ?? cur.revision); trustedMobileMemoCacheByScope.set(scope.scopeKey, { memos, revision: rev }); return { ...cur, memos, revision: rev }; }); }
    return { ok: true };
  } catch (err) { return { ok: false, error: classifyMobileMemoSyncError(err, "delete").message }; }
}
export async function restoreDeletedMobilePhoneMemo(assistantId: string, id: string, expectedVersion?: number, fetchImpl?: typeof fetch): Promise<{ ok: boolean; error?: string }> {
  const scope = captureScope(assistantId);
  if (!scope.server) return { ok: false, error: "离线无法恢复云端备忘录" };
  startMutation(scope.scopeKey, id);
  if (isMockServer(scope.server)) {
    const curList = await readPersistedDemoMemos(scope.scopeKey), cur = curList.find((m) => m.id === id);
    const demoErr = validateMobileDemoMemoMutation(cur, "restore", expectedVersion);
    if (demoErr || !cur) { if (isActiveScope(scope)) useMobilePhoneMemos.setState((st) => ({ ...st, memos: curList.filter((m) => m.assistantId === assistantId), revision: Math.max(st.revision, ...curList.map((m) => m.version)) })); return { ok: false, error: demoErr || "恢复失败，请核对最新列表" }; }
    const next = curList.map((m) => (m.id === id ? { ...m, deletedAt: null, version: m.version + 1 } : m));
    if (!(await writePersistedDemoMemos(scope.scopeKey, next))) return { ok: false, error: "演示模式本地存储不可用，恢复未完成保存" };
    demoRev = Math.max(demoRev + 1, cur.version + 1);
    if (isActiveScope(scope)) { const scoped = next.filter((m) => m.assistantId === assistantId); trustedMobileMemoCacheByScope.set(scope.scopeKey, { memos: scoped, revision: demoRev }); useMobilePhoneMemos.setState({ memos: scoped, revision: demoRev }); }
    return { ok: true };
  }
  try {
    const res = assertValidMobileMemoMutationResponse(await memoRequest<unknown>(scope.server, `/v1/assistant/memos/${encodeURIComponent(id)}/restore`, { body: { ...(expectedVersion !== undefined ? { expectedVersion } : {}), ...(scope.generationUid ? { expectedGenerationUid: scope.generationUid } : {}) }, fetchImpl }));
    if (isActiveScope(scope)) { memoLoadSeq += 1; useMobilePhoneMemos.setState((cur) => { const memos = mergeMonotonic(cur.memos, res.memo), rev = Math.max(cur.revision, res.revision ?? cur.revision); trustedMobileMemoCacheByScope.set(scope.scopeKey, { memos, revision: rev }); return { ...cur, memos, revision: rev }; }); }
    return { ok: true };
  } catch (err) { return { ok: false, error: classifyMobileMemoSyncError(err, "restore").message }; }
}
export async function fetchMobileArchivedGenerationMemos(assistantId: string, currentGenUid?: string | null, fetchImpl?: typeof fetch): Promise<{ ok: true; memos: AssistantMemoRecord[] } | { ok: false; error: string }> {
  const scope = captureScope(assistantId, currentGenUid);
  if (!assistantId || assistantId === "main" || !scope.server || isMockServer(scope.server)) return { ok: true, memos: [] };
  try {
    const res = assertValidMobileMemoListResponse(await memoRequest<unknown>(scope.server, `/v1/assistant/memos?${new URLSearchParams({ assistantId, allGenerations: "1" }).toString()}`, { fetchImpl }));
    const live = scope.generationUid ?? null;
    return { ok: true, memos: res.memos.filter((m) => m.deletedAt == null && m.assistantId === assistantId && (live ? m.assistantGenerationUid !== live : !m.assistantGenerationUid)) };
  } catch (err) { return { ok: false, error: classifyMobileMemoSyncError(err, "load").message }; }
}
export async function copyMobileArchivedMemoToCurrent(assistantId: string, memo: AssistantMemoRecord, currentGenUid?: string | null, fetchImpl?: typeof fetch): Promise<MobileCreateMemoResult> {
  const scope = captureScope(assistantId, currentGenUid);
  const draftKey = resolveArchiveCopyDraftKey(memo.id, memo.content, await readScopedDrafts(scope), mobileDraftFlight.graduatedForScope(scope.scopeKey), (k, r) => Boolean(mobileDraftFlight.lookupGraduation(scope.scopeKey, k, r)));
  const res = await createMobilePhoneMemo(assistantId, { content: memo.content, pinned: false, aiReferenceEnabled: false, draftKey, generationUid: currentGenUid ?? null, fetchImpl });
  if (res.ok) void loadMobilePhoneMemos(assistantId, { silent: true, fetchImpl, generationUid: currentGenUid ?? null });
  return res;
}
useSettings?.subscribe?.((s, prev) => { if (s.server !== prev.server || s.deviceId !== prev.deviceId) resetMobilePhoneMemos(useMobilePhoneMemos.getState().assistantId); });
