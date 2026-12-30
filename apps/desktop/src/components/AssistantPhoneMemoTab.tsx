/**
 * Companion Phone Memo App ("备忘录"):
 * - Clean calm list (search + write + per-draft resume/discard; pin icon without emoji; reversible back to phone).
 * - Clean calm editor (Back + sync badge + interactive Checklist + More panel for Pin / AI Reference / History / Delete).
 * - Rock-solid durability across Back, route switch, phone collapse, refresh, in-flight typing, cold restart
 *   (collision-free draft IDs), 1-to-1 create graduation, and strict per-session/per-assistant fencing so
 *   late responses never read another assistant's editor ref.
 */
import * as React from "react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
const useLayoutEffect = React.useLayoutEffect ?? useEffect;
import * as Lucide from "lucide-react";
const { ChevronLeft, X } = Lucide;
const Brain = Lucide.Brain ?? X, History = Lucide.History ?? X, MoreHorizontal = Lucide.MoreHorizontal ?? X, Pin = Lucide.Pin ?? X, Trash2 = Lucide.Trash2 ?? X, WifiOff = Lucide.WifiOff ?? X;
import { searchAssistantMemos, toggleMemoChecklistLine, type AssistantMemoRecord } from "@herdr-pocket/protocol";
import {
  allocateUniqueMemoDraftKey,
  bindPhoneMemoAssistantGeneration,
  cancelOrDeleteNewPhoneMemo,
  capturePhoneMemoOwner,
  clearLocalUnsyncedMemoDraft,
  consumePendingPhoneMemoResume,
  copyArchivedPhoneMemoToCurrent,
  createPhoneMemo,
  deletePhoneMemo,
  fetchArchivedGenerationPhoneMemos,
  getCurrentPhoneMemoScopeKey,
  getSavedPhoneMemoSearchQuery,
  loadPhoneMemos,
  lookupGraduatedPhoneMemoDraft,
  lookupSettledPhoneMemoPatch,
  phoneMemoStore,
  restoreDeletedPhoneMemo,
  restorePhoneMemoVersion,
  saveLocalUnsyncedMemoDraft,
  setSavedPhoneMemoSearchQuery,
  updatePhoneMemo,
  type DesktopMemoOwnerScope,
  type LocalUnsyncedMemoDraft,
} from "../lib/phoneMemoStore";
import { AssistantPhoneMemoList, MemoWritingSurface, type ScopedMemoActionNotice } from "./AssistantPhoneMemoList";
import { PocketButton, PocketIconButton, PocketSwitch, useToast } from "./PocketUI";

export interface AssistantPhoneMemoTabProps {
  assistantId: string;
  assistantName: string;
  generationUid?: string;
  onBackToPhone?: () => void;
  onRegisterBackHandler?: (fn: (() => boolean) | null) => void;
  onOpenAdvancedMemories?: (ctx?: { assistantId?: string; assistantName?: string; memoId?: string }) => void;
  onModeChange?: (kind: "list" | "edit") => void;
  onEditingModeChange?: (editing: boolean) => void;
  onCloseStandalone?: () => void;
}

type MemoMode =
  | { kind: "list"; trash: boolean }
  | { kind: "edit"; memoId: string; isNew: boolean };

function fmtShortTime(ts: number): string {
  try {
    const d = new Date(ts);
    return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  } catch {
    return "";
  }
}

export const AssistantPhoneMemoTab = memo(function AssistantPhoneMemoTab({
  assistantId,
  assistantName,
  generationUid,
  onBackToPhone,
  onRegisterBackHandler,
  onOpenAdvancedMemories,
  onModeChange,
  onEditingModeChange,
  onCloseStandalone,
}: AssistantPhoneMemoTabProps) {
  const toast = useToast();
  const rawState = phoneMemoStore.use((s) => s);
  const propGenUid = assistantId === "main" ? null : (generationUid?.trim() || null);
  const currentOwner = capturePhoneMemoOwner(assistantId, propGenUid);
  const currentScopeKey = currentOwner.scopeKey;
  const scopeMatches = rawState.scopeKey === currentScopeKey;
  const state = scopeMatches ? rawState : { ...rawState, memos: [], loaded: false, loading: true, error: null, unsyncedDrafts: {}, graduatedDrafts: {}, settledPatches: {} };
  const [query, setQuery] = useState(() => getSavedPhoneMemoSearchQuery(assistantId, propGenUid));
  const [mode, setMode] = useState<MemoMode>({ kind: "list", trash: false });
  const [draftText, setDraftText] = useState("");
  const [draftPinned, setDraftPinned] = useState(false);
  const [draftAiRef, setDraftAiRef] = useState(false);
  const [openedVersion, setOpenedVersion] = useState<number | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const [remoteDeleted, setRemoteDeleted] = useState(false);
  const [actionNotice, setActionNotice] = useState<ScopedMemoActionNotice | null>(null);

  const aliveRef = useRef(true);
  const modeRef = useRef<MemoMode>(mode); modeRef.current = mode;
  const draftTextRef = useRef(draftText); draftTextRef.current = draftText;
  const draftPinnedRef = useRef(draftPinned); draftPinnedRef.current = draftPinned;
  const draftAiRefRef = useRef(draftAiRef); draftAiRefRef.current = draftAiRef;
  const assistantIdRef = useRef(assistantId); assistantIdRef.current = assistantId;
  const propGenUidRef = useRef(propGenUid); propGenUidRef.current = propGenUid;
  const editorOwnerRef = useRef<DesktopMemoOwnerScope>(currentOwner);
  const editorDirtyRef = useRef(false);
  const deleteInFlightRef = useRef<string | null>(null);
  const deleteRequestedTargetRef = useRef<string | null>(null);
  const editSeqRef = useRef(0);
  const editorSessionRef = useRef(0);
  const saveAsInFlightRef = useRef<string | null>(null);
  const explicitAiSelectedRef = useRef(false);
  const openedVersionRef = useRef<number | undefined>(undefined);
  const setBaselineVersion = useCallback((v: number | undefined) => { openedVersionRef.current = v; setOpenedVersion(v); }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const loadPromiseRef = useRef<Promise<AssistantMemoRecord[] | null> | null>(null);
  useEffect(() => {
    bindPhoneMemoAssistantGeneration(assistantId, propGenUid ?? undefined);
    editorSessionRef.current += 1;
    editorOwnerRef.current = capturePhoneMemoOwner(assistantId, propGenUid);
    setSaving(false); setMode({ kind: "list", trash: false });
    setQuery(getSavedPhoneMemoSearchQuery(assistantId, propGenUid));
    setDraftText(""); setDraftPinned(false); setDraftAiRef(false); setSaving(false);
    setShowHistory(false); setShowInfo(false); setRemoteDeleted(false); setActionNotice(null);
    editorDirtyRef.current = false; setBaselineVersion(undefined);
    const opScopeKey = currentScopeKey;
    const req = loadPhoneMemos(assistantId, { generationUid: propGenUid });
    loadPromiseRef.current = req;
    void req.then((freshList) => {
      if (!aliveRef.current || freshList === null || assistantIdRef.current !== assistantId || getCurrentPhoneMemoScopeKey(assistantId, propGenUidRef.current) !== opScopeKey) return;
      const curMode = modeRef.current;
      if (curMode.kind !== "edit" || curMode.isNew) return;
      const fresh = freshList.find((m) => m.id === curMode.memoId && m.deletedAt == null) ?? null;
      const hasLocalDraft = editorDirtyRef.current || Boolean(phoneMemoStore.get().unsyncedDrafts[curMode.memoId]);
      if (!fresh) {
        if (hasLocalDraft) { setRemoteDeleted(true); return; }
        editorSessionRef.current += 1;
        setDraftText(""); setDraftPinned(false); setDraftAiRef(false); setBaselineVersion(undefined); setRemoteDeleted(false);
        setMode({ kind: "list", trash: false });
        emitScopedFeedback(assistantId, opScopeKey, "原备忘录已不存在或已在另一端删除", false);
      } else if (!hasLocalDraft && fresh.version > (openedVersionRef.current ?? 0)) {
        setDraftText(fresh.content); setDraftPinned(fresh.pinned); setDraftAiRef(fresh.aiReferenceEnabled); setBaselineVersion(fresh.version);
      }
    });
    return () => {
      const curMode = modeRef.current;
      if (curMode.kind !== "edit" || !editorDirtyRef.current || !draftTextRef.current.trim()) return;
      if (saveAsInFlightRef.current === `${editorOwnerRef.current.scopeKey}\0${curMode.memoId}`) return;
      stageCurrentLocalRef.current(draftTextRef.current, draftPinnedRef.current, draftAiRefRef.current);
      if (!curMode.isNew) void persistCurrentEditorRef.current({ silentEmpty: true, forceDirty: true });
      editorDirtyRef.current = false;
    };
  }, [assistantId, propGenUid, currentScopeKey, setBaselineVersion]);

  const emitScopedFeedback = useCallback(
    (opAssistant: string, opScopeKey: string, text: string, isError = false) => {
      if (!aliveRef.current || assistantIdRef.current !== opAssistant || getCurrentPhoneMemoScopeKey(opAssistant) !== opScopeKey) return;
      setActionNotice({ scopeKey: opScopeKey, assistantId: opAssistant, text, isError });
      toast(text, isError);
    },
    [toast],
  );

  const activeMemo: AssistantMemoRecord | null = useMemo(() => {
    if (mode.kind !== "edit" || mode.isNew) return null;
    return state.memos.find((m) => m.id === mode.memoId) ?? null;
  }, [mode, state.memos]);

  const activeUnsynced = mode.kind === "edit" ? state.unsyncedDrafts[mode.memoId] : undefined;
  const activeGraduated = mode.kind === "edit" && mode.isNew ? state.graduatedDrafts[mode.memoId] : undefined;
  const activeSettledPatch = mode.kind === "edit" && !mode.isNew ? state.settledPatches[mode.memoId] : undefined;

  // Adopt server memo identity/version immediately when an in-flight create graduates while this draft is re-opened.
  useEffect(() => {
    if (mode.kind !== "edit" || !mode.isNew || !activeGraduated) return;
    const nextMode: MemoMode = { kind: "edit", memoId: activeGraduated.memoId, isNew: false };
    modeRef.current = nextMode;
    setBaselineVersion(activeGraduated.version);
    const unchanged =
      draftTextRef.current === activeGraduated.syncedContent &&
      draftPinnedRef.current === activeGraduated.syncedPinned &&
      draftAiRefRef.current === activeGraduated.syncedAiRef;
    editorDirtyRef.current = !unchanged;
    setMode(nextMode);
  }, [mode, activeGraduated, setBaselineVersion]);

  // Causally adopt ONLY this client's own settled PATCH version (never blindly adopting a remote client's bump).
  useEffect(() => {
    if (mode.kind !== "edit" || mode.isNew || !activeSettledPatch) return;
    const base = openedVersionRef.current;
    if (base === undefined) return;
    const causal = lookupSettledPhoneMemoPatch(assistantId, mode.memoId, base);
    if (!causal || causal.toVersion <= base) return;
    setBaselineVersion(causal.toVersion);
    const unchanged =
      draftTextRef.current === causal.syncedContent &&
      draftPinnedRef.current === causal.syncedPinned &&
      draftAiRefRef.current === causal.syncedAiRef;
    if (unchanged) {
      editorDirtyRef.current = false;
    }
  }, [assistantId, mode, activeSettledPatch, setBaselineVersion]);
  const unsyncedList = useMemo(
    () =>
      Object.values(state.unsyncedDrafts)
        .filter((d) => d.assistantId === assistantId)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [state.unsyncedDrafts, assistantId],
  );
  const deletedCount = useMemo(
    () => state.memos.filter((m) => m.assistantId === assistantId && m.deletedAt != null).length,
    [state.memos, assistantId],
  );

  const hits = useMemo(
    () => searchAssistantMemos(state.memos, query, { assistantId, deletedOnly: mode.kind === "list" && mode.trash }),
    [state.memos, query, assistantId, mode],
  );

  const stageCurrentLocal = useCallback((nextText: string, nextPinned: boolean, nextAiRef: boolean) => {
    const curMode = modeRef.current;
    if (curMode.kind !== "edit" || !nextText.trim()) return;
    const opOwner = editorOwnerRef.current;
    const viewerOwner = { server: opOwner.server, deviceId: opOwner.deviceId, token: opOwner.token };
    const curStore = phoneMemoStore.get();
    const curUnsynced = curStore.scopeKey === opOwner.scopeKey ? curStore.unsyncedDrafts[curMode.memoId] : undefined;
    const expectedVersion = curUnsynced?.expectedVersion ?? openedVersionRef.current;
    const keepRealError = Boolean(curUnsynced && !curUnsynced.stageOnly && curUnsynced.error);
    saveLocalUnsyncedMemoDraft(opOwner.assistantId, {
      targetId: curMode.memoId, content: nextText, pinned: nextPinned, aiReferenceEnabled: nextAiRef,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      ...(curUnsynced?.errorKind ? { errorKind: curUnsynced.errorKind } : {}),
      stageOnly: !keepRealError, error: keepRealError ? curUnsynced!.error : "",
    }, opOwner.generationUid, viewerOwner);
  }, []);
  const stageCurrentLocalRef = useRef(stageCurrentLocal); stageCurrentLocalRef.current = stageCurrentLocal;

  const openEditor = useCallback(
    (memoId: string, opts?: { createNew?: boolean }) => {
      const curStore = phoneMemoStore.get();
      editorOwnerRef.current = capturePhoneMemoOwner(assistantId, propGenUidRef.current);
      editorSessionRef.current += 1;
      if (opts?.createNew) {
        const freshKey = allocateUniqueMemoDraftKey(curStore.unsyncedDrafts, curStore.graduatedDrafts);
        setSaving(false); setDraftText("");
        setDraftPinned(false);
        setDraftAiRef(false);
        editorDirtyRef.current = false;
        setBaselineVersion(undefined);
        editSeqRef.current += 1;
        setShowHistory(false);
        setShowInfo(false);
        setMode({ kind: "edit", memoId: freshKey, isNew: true });
        return;
      }
      const graduated = lookupGraduatedPhoneMemoDraft(assistantId, memoId, curStore.unsyncedDrafts[memoId]?.requestId);
      const resolvedId = graduated ? graduated.memoId : memoId;
      const existing = state.memos.find((m) => m.id === resolvedId) ?? curStore.memos.find((m) => m.id === resolvedId) ?? graduated?.memo ?? null;
      const unsynced = curStore.unsyncedDrafts[resolvedId] ?? curStore.unsyncedDrafts[memoId];
      const isNewDraft = !existing && (resolvedId === "new" || resolvedId.startsWith("new#") || resolvedId.startsWith("draft_") || resolvedId.startsWith("archive_copy:"));
      const nextContent = unsynced?.content ?? existing?.content ?? "";
      const nextPinned = unsynced?.pinned ?? existing?.pinned ?? false;
      const nextAiRef = unsynced?.aiReferenceEnabled ?? existing?.aiReferenceEnabled ?? false;
      const rawBase = unsynced?.expectedVersion ?? existing?.version;
      const causal = !isNewDraft && rawBase !== undefined ? lookupSettledPhoneMemoPatch(assistantId, resolvedId, rawBase) : undefined;
      const resolvedBase = causal ? causal.toVersion : rawBase;
      const alreadySyncedByOwnPatch = Boolean(causal && !unsynced && nextContent === causal.syncedContent && nextPinned === causal.syncedPinned && nextAiRef === causal.syncedAiRef);
      const purgedRemote = !isNewDraft && (unsynced?.errorKind === "not_found" || (!existing && curStore.loaded && !curStore.error));
      explicitAiSelectedRef.current = false;
      setSaving(false); setDraftText(nextContent); setDraftPinned(nextPinned); setDraftAiRef(purgedRemote ? false : nextAiRef);
      editorDirtyRef.current = Boolean(unsynced) && !alreadySyncedByOwnPatch;
      setBaselineVersion(resolvedBase); editSeqRef.current += 1; setShowHistory(false); setShowInfo(false);
      setRemoteDeleted(purgedRemote);
      setMode({ kind: "edit", memoId: resolvedId, isNew: isNewDraft });
    },
    [assistantId, state.memos, setBaselineVersion],
  );

  const appliedResumeRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const resumeId = consumePendingPhoneMemoResume(assistantId);
    if (!resumeId || appliedResumeRef.current === resumeId) return;
    appliedResumeRef.current = resumeId;
    const isDraftKey = resumeId === "new" || resumeId.startsWith("new#") || resumeId.startsWith("draft_") || resumeId.startsWith("archive_copy:") || Boolean(phoneMemoStore.get().unsyncedDrafts[resumeId]);
    if (isDraftKey || !loadPromiseRef.current) { openEditor(resumeId); return; }
    const opScopeKey = currentScopeKey;
    void loadPromiseRef.current.then((freshList) => {
      if (!aliveRef.current || assistantIdRef.current !== assistantId || getCurrentPhoneMemoScopeKey(assistantId) !== opScopeKey) return;
      if (freshList !== null && !freshList.some((m) => m.id === resumeId && m.deletedAt == null)) {
        emitScopedFeedback(assistantId, opScopeKey, "原备忘录已不存在或已在另一端删除", false);
        return;
      }
      openEditor(resumeId);
    });
  }, [assistantId, currentScopeKey, openEditor, emitScopedFeedback]);

  const persistCurrentEditor = useCallback(
    async (opts?: { silentEmpty?: boolean; forceDirty?: boolean }): Promise<boolean> => {
      const curMode = modeRef.current;
      if (curMode.kind !== "edit") return true;
      const raw = draftTextRef.current;
      const pinned = draftPinnedRef.current;
      const aiRef = draftAiRefRef.current;
      const opOwner = editorOwnerRef.current;
      const { assistantId: opAssistant, generationUid: opGenUid, scopeKey: opScopeKey } = opOwner;
      const viewerOwner = { server: opOwner.server, deviceId: opOwner.deviceId, token: opOwner.token };
      const sessionAtSubmit = editorSessionRef.current;
      const submittedEditSeq = editSeqRef.current;
      const curStore = phoneMemoStore.get();
      const scopeDrafts = curStore.scopeKey === opScopeKey ? curStore.unsyncedDrafts : {};
      const scopeMemos = curStore.scopeKey === opScopeKey ? curStore.memos : [];
      const gradAtSubmit = curMode.isNew ? lookupGraduatedPhoneMemoDraft(opAssistant, curMode.memoId, scopeDrafts[curMode.memoId]?.requestId, opGenUid, viewerOwner) : undefined;
      const effectiveMode: MemoMode = gradAtSubmit ? { kind: "edit", memoId: gradAtSubmit.memoId, isNew: false } : curMode;
      const curMemo = effectiveMode.isNew ? null : (scopeMemos.find((m) => m.id === effectiveMode.memoId) ?? gradAtSubmit?.memo ?? null);
      const curUnsynced = scopeDrafts[effectiveMode.memoId] ?? scopeDrafts[curMode.memoId];

      if (!raw.trim()) {
        if (effectiveMode.isNew) {
          clearLocalUnsyncedMemoDraft(opAssistant, effectiveMode.memoId, opGenUid, viewerOwner);
          return true;
        }
        if (!opts?.silentEmpty) toast("备忘录内容不能为空，已保留原内容", true);
        return false;
      }
      const rawExpected = curUnsynced?.expectedVersion ?? openedVersionRef.current ?? curMemo?.version;
      const causalAtSubmit = !effectiveMode.isNew && rawExpected !== undefined
        ? lookupSettledPhoneMemoPatch(opAssistant, effectiveMode.memoId, rawExpected, opGenUid, viewerOwner)
        : undefined;
      const expectedVersion = causalAtSubmit ? causalAtSubmit.toVersion : rawExpected;
      const matchesCausal = Boolean(causalAtSubmit && raw === causalAtSubmit.syncedContent && pinned === causalAtSubmit.syncedPinned && aiRef === causalAtSubmit.syncedAiRef);

      if (!effectiveMode.isNew && !curUnsynced && ((!editorDirtyRef.current && !opts?.forceDirty) || matchesCausal || Boolean(gradAtSubmit && curMemo && raw === curMemo.content && pinned === curMemo.pinned && aiRef === curMemo.aiReferenceEnabled))) {
        if (gradAtSubmit && curMemo) { modeRef.current = effectiveMode; setBaselineVersion(curMemo.version); editorDirtyRef.current = false; setMode(effectiveMode); }
        else if (causalAtSubmit) { setBaselineVersion(causalAtSubmit.toVersion); editorDirtyRef.current = false; }
        return true;
      }

      if (!effectiveMode.isNew && (remoteDeleted || curUnsynced?.errorKind === "not_found")) {
        if (saveAsInFlightRef.current === `${opScopeKey}\0${effectiveMode.memoId}`) return true;
        const msg = "原备忘录已在另一端永久删除，已保留本地草稿，不会自动新建；如需保存请点「另存为新备忘录」";
        const unchangedPurged = Boolean(curUnsynced && curUnsynced.errorKind === "not_found" && curUnsynced.content === raw && Boolean(curUnsynced.pinned) === pinned);
        if (!unchangedPurged) {
          saveLocalUnsyncedMemoDraft(opAssistant, { targetId: effectiveMode.memoId, content: raw, pinned, aiReferenceEnabled: aiRef, ...(expectedVersion !== undefined ? { expectedVersion } : {}), stageOnly: false, error: msg, errorKind: "not_found" }, opGenUid, viewerOwner);
        }
        toast(msg);
        return true;
      }

      setSaving(true);
      try {
        const res = effectiveMode.isNew
          ? await createPhoneMemo(opAssistant, { content: raw, pinned, aiReferenceEnabled: aiRef, draftKey: effectiveMode.memoId, generationUid: opGenUid, owner: viewerOwner })
          : await updatePhoneMemo(opAssistant, effectiveMode.memoId, { content: raw, pinned, aiReferenceEnabled: aiRef, expectedVersion, generationUid: opGenUid, owner: viewerOwner });

        const stillSameSession = aliveRef.current && assistantIdRef.current === opAssistant && editorSessionRef.current === sessionAtSubmit && getCurrentPhoneMemoScopeKey(opAssistant, propGenUidRef.current) === opScopeKey;
        if (!stillSameSession) return res.ok;

        const changedDuringFlight = editSeqRef.current !== submittedEditSeq && (draftTextRef.current !== raw || draftPinnedRef.current !== pinned || draftAiRefRef.current !== aiRef);
        if (!res.ok) {
          if (deleteRequestedTargetRef.current !== curMode.memoId) toast(res.error, true);
          const isPurgedErr = "errorKind" in res && res.errorKind === "not_found";
          if (isPurgedErr) setRemoteDeleted(true);
          const migrated = "migratedTargetId" in res && typeof res.migratedTargetId === "string" ? res.migratedTargetId : undefined;
          const nextTargetId = migrated ?? curMode.memoId;
          if (migrated) { setMode({ kind: "edit", memoId: migrated, isNew: false }); editorDirtyRef.current = false; }
          if (changedDuringFlight && draftTextRef.current.trim()) {
            saveLocalUnsyncedMemoDraft(opAssistant, { targetId: nextTargetId, content: draftTextRef.current, pinned: draftPinnedRef.current, aiReferenceEnabled: draftAiRefRef.current, ...(expectedVersion !== undefined ? { expectedVersion } : {}), error: res.error, ...(isPurgedErr ? { errorKind: "not_found" as const } : {}) }, opGenUid, viewerOwner);
          }
          return false;
        }

        setBaselineVersion(res.memo.version);
        if (curMode.isNew) {
          clearLocalUnsyncedMemoDraft(opAssistant, curMode.memoId, opGenUid, viewerOwner);
          setMode({ kind: "edit", memoId: res.memo.id, isNew: false });
        }
        if (changedDuringFlight && draftTextRef.current.trim()) {
          editorDirtyRef.current = true;
          saveLocalUnsyncedMemoDraft(opAssistant, { targetId: res.memo.id, content: draftTextRef.current, pinned: draftPinnedRef.current, aiReferenceEnabled: draftAiRefRef.current, expectedVersion: res.memo.version, error: "有未保存的新修改，请重新同步" }, opGenUid, viewerOwner);
          return false;
        }
        editorDirtyRef.current = false;
        return true;
      } finally {
        if (aliveRef.current && assistantIdRef.current === opAssistant && editorSessionRef.current === sessionAtSubmit) {
          setSaving(false);
        }
      }
    },
    [toast, setBaselineVersion],
  );
  const persistCurrentEditorRef = useRef(persistCurrentEditor); persistCurrentEditorRef.current = persistCurrentEditor;

  const handleBackToList = useCallback(async () => {
    const startSession = editorSessionRef.current;
    const startSeq = editSeqRef.current;
    const saved = await persistCurrentEditor({ silentEmpty: true });
    if (!aliveRef.current || editorSessionRef.current !== startSession) return;
    if (!saved && editSeqRef.current !== startSeq && draftTextRef.current.trim()) return;
    editorSessionRef.current += 1;
    setSaving(false); setMode({ kind: "list", trash: false });
  }, [persistCurrentEditor]);

  const editing = mode.kind === "edit" && editorOwnerRef.current.scopeKey === currentScopeKey;
  const editingObserver = useRef(onEditingModeChange);
  useLayoutEffect(() => { editingObserver.current = onEditingModeChange; }, [onEditingModeChange]);
  useLayoutEffect(() => {
    if (!editing) return;
    editingObserver.current?.(true);
    return () => editingObserver.current?.(false);
  }, [editing]);

  useEffect(() => {
    onModeChange?.(mode.kind);
  }, [mode.kind, onModeChange]);

  useEffect(() => {
    if (!onRegisterBackHandler) return;
    onRegisterBackHandler(() => {
      const cur = modeRef.current;
      if (cur.kind === "edit") {
        void handleBackToList();
        return true;
      }
      if (cur.trash) {
        setMode({ kind: "list", trash: false });
        return true;
      }
      setSavedPhoneMemoSearchQuery(assistantIdRef.current, "");
      return false;
    });
    return () => onRegisterBackHandler(null);
  }, [onRegisterBackHandler, handleBackToList]);

  const editText = useCallback((next: string) => {
    if (next === draftTextRef.current) return;
    editorDirtyRef.current = true;
    editSeqRef.current += 1;
    draftTextRef.current = next;
    setDraftText(next);
    stageCurrentLocal(next, draftPinnedRef.current, draftAiRefRef.current);
  }, [stageCurrentLocal]);

  const handleToggleChecklistLine = useCallback((lineIndex: number) => {
    editText(toggleMemoChecklistLine(draftTextRef.current, lineIndex));
  }, [editText]);

  const handleRestoreVersion = useCallback(
    async (version: number) => {
      if (!activeMemo) return;
      const seenVersion = activeUnsynced?.expectedVersion ?? openedVersionRef.current ?? activeMemo.version;
      const localText = draftTextRef.current;
      if (editorDirtyRef.current && localText.trim() && localText !== activeMemo.content) {
        saveLocalUnsyncedMemoDraft(assistantId, { targetId: `backup:${activeMemo.id}:${Date.now()}`, content: localText, pinned: draftPinnedRef.current, aiReferenceEnabled: draftAiRefRef.current, expectedVersion: seenVersion, error: `恢复第 ${version} 版前的未保存本地备份` });
      }
      setSaving(true);
      try {
        const res = await restorePhoneMemoVersion(assistantId, activeMemo.id, version, seenVersion);
        if (!res.ok) { toast(res.error, true); return; }
        setDraftText(res.memo.content);
        setBaselineVersion(res.memo.version);
        editorDirtyRef.current = false;
        setShowHistory(false);
        toast(`已恢复到第 ${version} 版（改前内容仍保留在历史版本中）`);
      } finally {
        setSaving(false);
      }
    },
    [activeMemo, activeUnsynced, assistantId, toast, setBaselineVersion],
  );

  const handleDeleteCurrent = useCallback(async () => {
    const curMode = modeRef.current;
    if (curMode.kind !== "edit") return;
    const opAssistant = assistantIdRef.current;
    const opScopeKey = getCurrentPhoneMemoScopeKey(opAssistant);
    const flightKey = `${opScopeKey}\0${curMode.memoId}`;
    if (deleteInFlightRef.current === flightKey) return;
    deleteInFlightRef.current = flightKey;
    deleteRequestedTargetRef.current = curMode.memoId;
    const startSession = editorSessionRef.current;
    const isSameScope = () => aliveRef.current && assistantIdRef.current === opAssistant && getCurrentPhoneMemoScopeKey(opAssistant) === opScopeKey;
    try {
      if (curMode.isNew) {
        setSaving(true);
        const res = await cancelOrDeleteNewPhoneMemo(opAssistant, curMode.memoId);
        if (!isSameScope()) return;
        const sameEditor = editorSessionRef.current === startSession;
        if (sameEditor) setSaving(false);
        if (!res.ok) {
          emitScopedFeedback(opAssistant, opScopeKey, res.error || "未能确认删除结果，请核对最新列表", true);
          void loadPhoneMemos(opAssistant, { silent: true });
          if (sameEditor) {
            if (res.memo) { setBaselineVersion(res.memo.version); setMode({ kind: "edit", memoId: res.memo.id, isNew: false }); }
            else if (res.migratedTargetId) { setMode({ kind: "edit", memoId: res.migratedTargetId, isNew: false }); }
          }
          return;
        }
        if (res.deleted) emitScopedFeedback(opAssistant, opScopeKey, "已移至最近删除，可随时恢复", false);
        if (sameEditor) { editorSessionRef.current += 1; setMode({ kind: "list", trash: false }); }
        return;
      }
      const seenVersion = activeUnsynced?.expectedVersion ?? openedVersionRef.current ?? activeMemo?.version;
      let deleteVersion = seenVersion;
      const hasUnsavedChanges = Boolean(
        activeMemo && (editorDirtyRef.current || activeUnsynced) && draftTextRef.current.trim() &&
        (draftTextRef.current !== activeMemo.content || draftPinnedRef.current !== activeMemo.pinned || draftAiRefRef.current !== activeMemo.aiReferenceEnabled),
      );
      if (hasUnsavedChanges && activeMemo) {
        const saved = await updatePhoneMemo(opAssistant, curMode.memoId, { content: draftTextRef.current, pinned: draftPinnedRef.current, aiReferenceEnabled: draftAiRefRef.current, expectedVersion: seenVersion });
        if (!isSameScope()) return;
        if (!saved.ok) { emitScopedFeedback(opAssistant, opScopeKey, `删除前未能保存新修改：${saved.error}`, true); return; }
        deleteVersion = saved.memo.version;
        setBaselineVersion(saved.memo.version);
        editorDirtyRef.current = false;
      }
      const res = await deletePhoneMemo(opAssistant, curMode.memoId, false, deleteVersion);
      if (!isSameScope()) return;
      if (!res.ok) {
        emitScopedFeedback(opAssistant, opScopeKey, res.error || "未能确认删除结果，请核对最新列表", true);
        void loadPhoneMemos(opAssistant, { silent: true });
        return;
      }
      emitScopedFeedback(opAssistant, opScopeKey, "已移至最近删除，可随时恢复", false);
      if (editorSessionRef.current === startSession) { editorSessionRef.current += 1; setMode({ kind: "list", trash: false }); }
    } finally {
      if (deleteInFlightRef.current === flightKey) deleteInFlightRef.current = null;
      if (deleteRequestedTargetRef.current === curMode.memoId) deleteRequestedTargetRef.current = null;
    }
  }, [activeMemo, activeUnsynced, emitScopedFeedback, setBaselineVersion]);

  const handleDiscardDraft = useCallback(async (draft: LocalUnsyncedMemoDraft) => {
    const opAssistant = assistantIdRef.current;
    const opScopeKey = getCurrentPhoneMemoScopeKey(opAssistant);
    const isNewSlot = draft.targetId === "new" || draft.targetId.startsWith("new#") || draft.targetId.startsWith("draft_") || draft.targetId.startsWith("archive_copy:") || draft.submittedContent !== undefined;
    if (!isNewSlot) {
      clearLocalUnsyncedMemoDraft(opAssistant, draft.targetId);
      emitScopedFeedback(opAssistant, opScopeKey, "已删除本地未同步草稿", false);
      return;
    }
    const res = await cancelOrDeleteNewPhoneMemo(opAssistant, draft.targetId);
    if (!aliveRef.current || assistantIdRef.current !== opAssistant || getCurrentPhoneMemoScopeKey(opAssistant) !== opScopeKey) return;
    if (!res.ok) {
      emitScopedFeedback(opAssistant, opScopeKey, res.error || "未能确认删除结果，请核对最新列表", true);
      void loadPhoneMemos(opAssistant, { silent: true });
      return;
    }
    emitScopedFeedback(opAssistant, opScopeKey, res.deleted ? "已移至最近删除，可随时恢复" : "已删除本地未同步草稿", false);
  }, [emitScopedFeedback]);

  const handleRestoreDeleted = useCallback(async (item: AssistantMemoRecord) => {
    const opAssistant = assistantIdRef.current;
    const opScopeKey = getCurrentPhoneMemoScopeKey(opAssistant);
    const res = await restoreDeletedPhoneMemo(opAssistant, item.id, item.version);
    if (res.ok) emitScopedFeedback(opAssistant, opScopeKey, "已恢复备忘录", false);
    else {
      emitScopedFeedback(opAssistant, opScopeKey, res.error || "恢复失败", true);
      void loadPhoneMemos(opAssistant, { silent: true });
    }
  }, [emitScopedFeedback]);

  const handlePurgeDeleted = useCallback(async (item: AssistantMemoRecord, expectedVersion: number) => {
    const opAssistant = assistantIdRef.current;
    const opScopeKey = getCurrentPhoneMemoScopeKey(opAssistant);
    const res = await deletePhoneMemo(opAssistant, item.id, true, expectedVersion);
    if (res.ok) emitScopedFeedback(opAssistant, opScopeKey, "已永久删除这条备忘录及历史", false);
    else {
      emitScopedFeedback(opAssistant, opScopeKey, res.error || "未能确认永久删除结果，请核对最新列表", true);
      void loadPhoneMemos(opAssistant, { silent: true });
    }
  }, [emitScopedFeedback]);

  const handleSaveAsNewMemo = useCallback(async () => {
    const curMode = modeRef.current;
    if (curMode.kind !== "edit") return;
    const raw = draftTextRef.current;
    if (!raw.trim()) return;
    const opAssistant = assistantIdRef.current;
    const opScopeKey = getCurrentPhoneMemoScopeKey(opAssistant);
    const oldTargetId = curMode.memoId;
    const flightKey = `${opScopeKey}\0${oldTargetId}`;
    if (saveAsInFlightRef.current === flightKey) return;
    saveAsInFlightRef.current = flightKey;
    const sessionAtSubmit = editorSessionRef.current;
    const submittedEditSeq = editSeqRef.current;
    const pinnedAtSubmit = draftPinnedRef.current;
    const wantAiRef = explicitAiSelectedRef.current ? draftAiRefRef.current : false;
    setSaving(true);
    try {
      const res = await createPhoneMemo(opAssistant, { content: raw, pinned: pinnedAtSubmit, aiReferenceEnabled: wantAiRef, draftKey: oldTargetId, preserveErrorKind: "not_found" });
      const stillSameSession = aliveRef.current && assistantIdRef.current === opAssistant && editorSessionRef.current === sessionAtSubmit && getCurrentPhoneMemoScopeKey(opAssistant) === opScopeKey;
      if (!stillSameSession) return;
      if (!res.ok) { toast(res.error, true); return; }
      const changedDuringFlight = editSeqRef.current !== submittedEditSeq && (draftTextRef.current !== raw || draftPinnedRef.current !== pinnedAtSubmit || (explicitAiSelectedRef.current && draftAiRefRef.current !== wantAiRef));
      const nextMode: MemoMode = { kind: "edit", memoId: res.memo.id, isNew: false };
      modeRef.current = nextMode; setBaselineVersion(res.memo.version); setRemoteDeleted(false); setMode(nextMode);
      if (changedDuringFlight && draftTextRef.current.trim()) {
        editorDirtyRef.current = true;
        saveLocalUnsyncedMemoDraft(opAssistant, { targetId: res.memo.id, content: draftTextRef.current, pinned: draftPinnedRef.current, aiReferenceEnabled: explicitAiSelectedRef.current ? draftAiRefRef.current : res.memo.aiReferenceEnabled, expectedVersion: res.memo.version, stageOnly: true, error: "" });
      } else {
        setDraftAiRef(res.memo.aiReferenceEnabled); editorDirtyRef.current = false;
        emitScopedFeedback(opAssistant, opScopeKey, res.memo.aiReferenceEnabled ? "已另存为新备忘录" : "已另存为新备忘录（默认关闭助理参考，需要时可手动开启）", false);
      }
    } finally {
      if (saveAsInFlightRef.current === flightKey) saveAsInFlightRef.current = null;
      if (aliveRef.current && assistantIdRef.current === opAssistant && editorSessionRef.current === sessionAtSubmit) setSaving(false);
    }
  }, [emitScopedFeedback, setBaselineVersion, toast]);

  if (mode.kind === "edit" && editorOwnerRef.current.scopeKey === currentScopeKey) {
    const remoteAhead = Boolean(activeMemo && openedVersion !== undefined && activeMemo.version > openedVersion);
    const showUnsyncedErrorBanner = Boolean(
      activeUnsynced && (activeUnsynced.persistedLocally === false || (!activeUnsynced.stageOnly && Boolean(activeUnsynced.error))),
    );
    const isPurgedRemote = Boolean(!mode.isNew && (activeUnsynced?.errorKind === "not_found" || (!activeMemo && remoteDeleted)));
    const storageFull = activeUnsynced?.persistedLocally === false;
    const hasConflict = showUnsyncedErrorBanner && activeUnsynced?.errorKind === "conflict";
    const syncLabel = storageFull ? "未能暂存" : isPurgedRemote ? "原件已删" :
      hasConflict ? "版本冲突" : showUnsyncedErrorBanner ? "未同步" : remoteAhead ? "有更新" : saving ? "保存中…" :
      activeUnsynced?.stageOnly ? "本地暂存" : activeMemo ? "已保存" : "自动保存";
    const editorScopedNotice =
      actionNotice && actionNotice.scopeKey === currentScopeKey && actionNotice.assistantId === assistantId
        ? actionNotice
        : null;

    return (
      <section className="ap-page phone-memo-editor" data-testid="phone-memo-editor" aria-label={assistantName + " · 备忘录"}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !showInfo || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          setShowHistory(false);
          setShowInfo(false);
          event.currentTarget.querySelector<HTMLButtonElement>(".memo-info-trigger")?.focus();
        }}>
        <div className="memo-editor-head">
          <PocketButton size="sm" variant="ghost" aria-label="返回备忘录并自动保存" data-testid="phone-memo-back" onClick={() => void handleBackToList()}>
            <ChevronLeft size={17} aria-hidden="true" /> 备忘录
          </PocketButton>
          <span className="memo-sync" data-testid="phone-memo-sync-status" role="status">{syncLabel}</span>
          <PocketIconButton className="memo-info-trigger" size="sm" aria-label="更多操作与详情" aria-expanded={showInfo}
            data-testid="phone-memo-info-btn" onClick={() => { setShowInfo((v) => !v); setShowHistory(false); }}>
            <MoreHorizontal size={18} />
          </PocketIconButton>
          {onCloseStandalone && (
            <PocketIconButton size="sm" aria-label="关闭备忘录" data-testid="phone-memo-close-standalone" onClick={onCloseStandalone}>
              <X size={16} />
            </PocketIconButton>
          )}
        </div>

        <div className="memo-notices">
          {isPurgedRemote ? (
            <div className="ap-note" role="alert" data-testid="phone-memo-remote-deleted-banner">
              <span>{storageFull ? "原件已删，未能存入本地。请立即复制备份。" : "原备忘录已在另一端永久删除，已保留本地草稿，不会自动新建"}</span>
              <PocketButton size="sm" variant="soft" disabled={saving} data-testid="phone-memo-save-as-new" onClick={() => void handleSaveAsNewMemo()}>另存为新备忘录</PocketButton>
            </div>
          ) : showUnsyncedErrorBanner && activeUnsynced ? (
            <div className="ap-note" role="alert" data-testid="phone-memo-unsynced-banner">
              <span className="memo-error">
                <WifiOff size={13} /> {activeUnsynced.persistedLocally === false ? "本地存储空间不足，刷新页面将丢失，请立即复制备份" : activeUnsynced.error}
              </span>
              <PocketButton size="sm" variant="soft" data-testid="phone-memo-retry-sync" onClick={() => void persistCurrentEditor()}>重试同步</PocketButton>
            </div>
          ) : remoteAhead && activeMemo ? (
            <div className="ap-note" role="alert" data-testid="phone-memo-remote-ahead-banner">
              <span>另一端已更新至 v{activeMemo.version}，请先查看最新内容</span>
              <PocketButton size="sm" variant="soft" data-testid="phone-memo-load-latest" onClick={() => {
                if (editorDirtyRef.current && draftTextRef.current.trim() && draftTextRef.current !== activeMemo.content) saveLocalUnsyncedMemoDraft(assistantId, { targetId: `backup:${activeMemo.id}:${Date.now()}`, content: draftTextRef.current, pinned: draftPinnedRef.current, aiReferenceEnabled: draftAiRefRef.current, expectedVersion: openedVersionRef.current, error: `查看 v${activeMemo.version} 前的本地备份` });
                setDraftText(activeMemo.content); setDraftPinned(activeMemo.pinned); setDraftAiRef(activeMemo.aiReferenceEnabled); setBaselineVersion(activeMemo.version); editorDirtyRef.current = false;
              }}>查看最新</PocketButton>
            </div>
          ) : null}

          {editorScopedNotice && (
            <div className="ap-note" role={editorScopedNotice.isError ? "alert" : "status"} data-testid="phone-memo-action-notice">
              <span>{editorScopedNotice.text}</span>
              <PocketIconButton size="sm" aria-label="关闭提示" onClick={() => setActionNotice(null)}><X size={12} /></PocketIconButton>
            </div>
          )}
        </div>
        <div className="memo-options">
          {showInfo && (
            <div data-testid="phone-memo-info-panel" className="memo-info">
              <div className="memo-permission">
                <div>
                  <strong>允许「{assistantName}」参考这条备忘录</strong>
                  <p>{draftAiRef ? "仅供这位助理在相关判断中使用，不会自动发消息或创建提醒。" : "默认关闭，助理不会使用这条内容。"}</p>
                </div>
                <PocketSwitch
                  checked={draftAiRef}
                  onCheckedChange={(checked) => { explicitAiSelectedRef.current = true; editorDirtyRef.current = true; editSeqRef.current += 1; draftAiRefRef.current = checked; setDraftAiRef(checked); stageCurrentLocal(draftTextRef.current, draftPinnedRef.current, checked); }}
                  aria-label="允许助理参考这条备忘录"
                />
              </div>
              <div className="memo-commands">
                <PocketButton size="sm" variant={draftPinned ? "soft" : "ghost"} data-testid="phone-memo-pin-btn" onClick={() => { editorDirtyRef.current = true; editSeqRef.current += 1; const next = !draftPinnedRef.current; draftPinnedRef.current = next; setDraftPinned(next); stageCurrentLocal(draftTextRef.current, next, draftAiRefRef.current); }}>
                  <Pin size={12} /> {draftPinned ? "已置顶" : "置顶"}
                </PocketButton>
                {activeMemo && activeMemo.previousVersions.length > 0 && (
                  <PocketButton size="sm" variant="ghost" data-testid="phone-memo-history-btn" onClick={() => setShowHistory((v) => !v)}>
                    <History size={12} /> 历史版本 ({activeMemo.previousVersions.length})
                  </PocketButton>
                )}
                {onOpenAdvancedMemories && (
                  <PocketButton size="sm" variant="ghost" data-testid="phone-memo-open-mesh" onClick={() => onOpenAdvancedMemories({ assistantId, assistantName, memoId: mode.memoId })}>
                    <Brain size={12} /> 查看助理记忆
                  </PocketButton>
                )}
                <PocketButton size="sm" variant="ghost" data-testid="phone-memo-delete-btn" onClick={() => void handleDeleteCurrent()}>
                  <Trash2 size={12} /> 移至最近删除
                </PocketButton>
              </div>
            </div>
          )}

          {showHistory && activeMemo && (
            <div data-testid="phone-memo-history-panel" style={{ padding: "8px 12px", borderBottom: "1px solid var(--ap-line, rgba(128,128,128,0.16))", maxHeight: 150, overflowY: "auto" }}>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 6 }}>保留的改前版本</div>
              {activeMemo.previousVersions.slice().reverse().map((rev) => (
                <div key={rev.version} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "4px 0" }}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 11, fontWeight: 600 }}>v{rev.version} · {fmtShortTime(rev.savedAt)}</div>
                    <div className="faint truncate" style={{ fontSize: 11 }}>{rev.content.replace(/\n+/g, " ")}</div>
                  </div>
                  <PocketButton size="sm" variant="ghost" data-testid={`phone-memo-restore-v-${rev.version}`} onClick={() => void handleRestoreVersion(rev.version)}>
                    恢复此版
                  </PocketButton>
                </div>
              ))}
            </div>
          )}
        </div>
        <MemoWritingSurface
          key={editorSessionRef.current}
          text={draftText}
          onTextChange={editText}
          onToggle={handleToggleChecklistLine}
        />
      </section>
    );
  }

  return (
    <AssistantPhoneMemoList
      assistantId={assistantId} assistantName={assistantName} scopeKey={currentScopeKey} generationUid={propGenUid} inTrash={mode.kind === "list" && mode.trash} query={query}
      loaded={state.loaded} loading={state.loading} error={state.error} actionNotice={actionNotice} unsyncedList={unsyncedList}
      deletedCount={deletedCount} hits={hits} onBackToPhone={onBackToPhone}
      onQueryChange={(next) => { setQuery(next); setSavedPhoneMemoSearchQuery(assistantId, next, propGenUid); }}
      onToggleTrash={(next) => setMode({ kind: "list", trash: next })} onOpenAdvancedMemories={onOpenAdvancedMemories}
      onOpenEditor={openEditor} onRetryLoad={() => void loadPhoneMemos(assistantId, { generationUid: propGenUid })} onDismissNotice={() => setActionNotice(null)}
      onDiscardDraft={handleDiscardDraft} onRestoreDeleted={handleRestoreDeleted} onPurgeDeleted={handlePurgeDeleted}
      onLoadArchived={() => fetchArchivedGenerationPhoneMemos(assistantId, propGenUid)}
      onCopyArchived={(memo) => copyArchivedPhoneMemoToCurrent(assistantId, memo, propGenUid)}
    />
  );
});
