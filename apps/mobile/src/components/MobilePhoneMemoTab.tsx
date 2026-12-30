/**
 * Native Mobile Companion Phone Memo App ("备忘录"):
 * - Top search + bottom write button, first line auto-becomes title, zero upfront title/category modal.
 * - Unified save/draft chain across inner Back, system Back, and phone sheet dismiss (never loses text).
 * - Fresh unique draft keys per new note, edit-sequence protection against in-flight saves, pinned baseline
 *   expectedVersion on offline edits, and pre-restore backup of unsaved local text before version revert.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { searchAssistantMemos, toggleMemoChecklistLine, type AssistantMemoRecord } from "@herdr-pocket/protocol";
import type { MobilePhoneSkinPalette } from "../lib/mobilePhoneSkins";
import {
  allocateUniqueMobileMemoDraftKey,
  bindMobilePhoneMemoAssistantGeneration,
  cancelOrDeleteNewMobilePhoneMemo,
  captureMobileMemoOwner,
  clearMobileUnsyncedMemoDraft,
  consumePendingMobileMemoResume, copyMobileArchivedMemoToCurrent, createMobilePhoneMemo, deleteMobilePhoneMemo, fetchMobileArchivedGenerationMemos,
  getCurrentMobileMemoScopeKey,
  getSavedMobileMemoSearchQuery,
  loadMobilePhoneMemos,
  lookupGraduatedMobileMemoDraft,
  lookupSettledMobileMemoPatch,
  restoreDeletedMobilePhoneMemo,
  restoreMobilePhoneMemoVersion,
  saveMobileUnsyncedMemoDraft,
  setSavedMobileMemoSearchQuery,
  updateMobilePhoneMemo,
  useMobilePhoneMemos,
  type MobileMemoOwnerScope,
  type MobileUnsyncedMemoDraft,
} from "../lib/mobilePhoneMemoStore";
import { MobilePhoneMemoList, type ScopedMobileMemoNotice } from "./MobilePhoneMemoList";
import { fonts } from "../theme/tokens";

export interface MobilePhoneMemoTabProps {
  assistantId: string;
  assistantName: string;
  generationUid?: string;
  skin: MobilePhoneSkinPalette;
  fetchImpl?: typeof fetch;
  initialMemoId?: string;
  onBackToPhone: () => void;
  onOpenAdvancedMemories?: (ctx?: { assistantId?: string; assistantName?: string; memoId?: string }) => void;
  onStatusHint?: (msg: string) => void;
  onRegisterBackHandler?: (fn: (() => boolean) | null) => void;
}

type Mode =
  | { kind: "list"; trash: boolean }
  | { kind: "edit"; memoId: string; isNew: boolean };

export const MobilePhoneMemoTab = memo(function MobilePhoneMemoTab({
  assistantId,
  assistantName,
  generationUid,
  skin,
  fetchImpl,
  initialMemoId,
  onBackToPhone,
  onOpenAdvancedMemories,
  onStatusHint,
  onRegisterBackHandler,
}: MobilePhoneMemoTabProps) {
  const storeScopeKey = useMobilePhoneMemos((s) => s.scopeKey);
  const viewerServer = useMobilePhoneMemos((s) => s.viewerServer);
  const viewerDeviceId = useMobilePhoneMemos((s) => s.viewerDeviceId);
  const rawMemos = useMobilePhoneMemos((s) => s.memos);
  const rawLoaded = useMobilePhoneMemos((s) => s.loaded);
  const rawLoading = useMobilePhoneMemos((s) => s.loading);
  const rawError = useMobilePhoneMemos((s) => s.error);
  const rawUnsynced = useMobilePhoneMemos((s) => s.unsyncedDrafts);
  const rawGraduated = useMobilePhoneMemos((s) => s.graduatedDrafts);
  const rawSettled = useMobilePhoneMemos((s) => s.settledPatches);
  const propGenUid = assistantId === "main" ? null : (generationUid?.trim() || null);
  const currentOwner = captureMobileMemoOwner(assistantId, propGenUid);
  void viewerServer; void viewerDeviceId;
  const currentScopeKey = currentOwner.scopeKey;
  const scopeMatches = storeScopeKey === currentScopeKey;
  const memos = scopeMatches ? rawMemos : [];
  const loaded = scopeMatches ? rawLoaded : false;
  const loading = scopeMatches ? rawLoading : true;
  const error = scopeMatches ? rawError : null;
  const unsyncedDrafts = scopeMatches ? rawUnsynced : {};
  const graduatedDrafts = scopeMatches ? rawGraduated : {};
  const settledPatches = scopeMatches ? rawSettled : {};

  const [query, setQuery] = useState(() => getSavedMobileMemoSearchQuery(assistantId, propGenUid));
  const [mode, setMode] = useState<Mode>({ kind: "list", trash: false });
  const [draftText, setDraftText] = useState("");
  const [draftPinned, setDraftPinned] = useState(false);
  const [draftAiRef, setDraftAiRef] = useState(false);
  const [openedVersion, setOpenedVersion] = useState<number | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [checklistView, setChecklistView] = useState(false);
  const [showOptions, setShowOptions] = useState(false);
  const [remoteDeleted, setRemoteDeleted] = useState(false);
  const [actionNotice, setActionNotice] = useState<ScopedMobileMemoNotice | null>(null);

  const aliveRef = useRef(true);
  const modeRef = useRef<Mode>(mode); modeRef.current = mode;
  const draftTextRef = useRef(draftText); draftTextRef.current = draftText;
  const draftPinnedRef = useRef(draftPinned); draftPinnedRef.current = draftPinned;
  const draftAiRefRef = useRef(draftAiRef); draftAiRefRef.current = draftAiRef;
  const dirtyRef = useRef(false);
  const deleteInFlightRef = useRef<string | null>(null);
  const deleteRequestedTargetRef = useRef<string | null>(null);
  const editSeqRef = useRef(0);
  const editorSessionRef = useRef(0);
  const saveAsInFlightRef = useRef<string | null>(null);
  const explicitAiSelectedRef = useRef(false);
  const openedVersionRef = useRef<number | undefined>(undefined);
  const assistantIdRef = useRef(assistantId); assistantIdRef.current = assistantId;
  const propGenUidRef = useRef(propGenUid); propGenUidRef.current = propGenUid;
  const onStatusHintRef = useRef(onStatusHint); onStatusHintRef.current = onStatusHint;
  const editorOwnerRef = useRef<MobileMemoOwnerScope>(currentOwner);
  const setBaselineVersion = useCallback((v: number | undefined) => { openedVersionRef.current = v; setOpenedVersion(v); }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const loadPromiseRef = useRef<Promise<AssistantMemoRecord[] | null> | null>(null);
  useEffect(() => {
    bindMobilePhoneMemoAssistantGeneration(assistantId, propGenUid ?? undefined);
    editorSessionRef.current += 1;
    editorOwnerRef.current = captureMobileMemoOwner(assistantId, propGenUid);
    setSaving(false); setMode({ kind: "list", trash: false });
    setQuery(getSavedMobileMemoSearchQuery(assistantId, propGenUid));
    setDraftText(""); setDraftPinned(false); setDraftAiRef(false); setSaving(false);
    setShowHistory(false); setShowOptions(false); setRemoteDeleted(false); setActionNotice(null);
    dirtyRef.current = false; setBaselineVersion(undefined);
    const opScopeKey = currentScopeKey;
    const req = loadMobilePhoneMemos(assistantId, { fetchImpl, generationUid: propGenUid });
    loadPromiseRef.current = req;
    void req.then((freshList) => {
      if (!aliveRef.current || freshList === null || assistantIdRef.current !== assistantId || getCurrentMobileMemoScopeKey(assistantId, propGenUidRef.current) !== opScopeKey) return;
      const curMode = modeRef.current;
      if (curMode.kind !== "edit" || curMode.isNew) return;
      const curStore = useMobilePhoneMemos.getState();
      const fresh = freshList.find((m) => m.id === curMode.memoId && m.deletedAt == null) ?? null;
      const hasLocalDraft = dirtyRef.current || Boolean(curStore.unsyncedDrafts[curMode.memoId]);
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
      if (curMode.kind !== "edit" || !dirtyRef.current || !draftTextRef.current.trim()) return;
      if (saveAsInFlightRef.current === `${editorOwnerRef.current.scopeKey}\0${curMode.memoId}`) return;
      void persistEditorRef.current({ silentEmpty: true, forceDirty: true });
      dirtyRef.current = false;
    };
  }, [assistantId, propGenUid, currentScopeKey, fetchImpl, setBaselineVersion]);

  const emitScopedFeedback = useCallback(
    (opAssistant: string, opScopeKey: string, text: string, isError = false) => {
      if (!aliveRef.current || assistantIdRef.current !== opAssistant || getCurrentMobileMemoScopeKey(opAssistant, propGenUidRef.current) !== opScopeKey) return;
      setActionNotice({ scopeKey: opScopeKey, assistantId: opAssistant, text, isError });
      onStatusHintRef.current?.(text);
    },
    [],
  );

  const activeMemo: AssistantMemoRecord | null = useMemo(
    () => (mode.kind === "edit" && !mode.isNew ? memos.find((m) => m.id === mode.memoId) ?? null : null),
    [mode, memos],
  );
  const activeUnsynced = mode.kind === "edit" ? unsyncedDrafts[mode.memoId] : undefined;
  const activeGraduated = mode.kind === "edit" && mode.isNew ? graduatedDrafts[mode.memoId] : undefined;
  const activeSettledPatch = mode.kind === "edit" && !mode.isNew ? settledPatches[mode.memoId] : undefined;

  useEffect(() => {
    if (mode.kind !== "edit" || !mode.isNew || !activeGraduated) return;
    const nextMode: Mode = { kind: "edit", memoId: activeGraduated.memoId, isNew: false };
    modeRef.current = nextMode;
    setBaselineVersion(activeGraduated.version);
    const unchanged =
      draftTextRef.current === activeGraduated.syncedContent &&
      draftPinnedRef.current === activeGraduated.syncedPinned &&
      draftAiRefRef.current === activeGraduated.syncedAiRef;
    dirtyRef.current = !unchanged;
    setMode(nextMode);
  }, [mode, activeGraduated, setBaselineVersion]);

  // Causally adopt ONLY this client's own settled PATCH version (never blindly adopting a remote client's bump).
  useEffect(() => {
    if (mode.kind !== "edit" || mode.isNew || !activeSettledPatch) return;
    const base = openedVersionRef.current;
    if (base === undefined) return;
    const causal = lookupSettledMobileMemoPatch(assistantId, mode.memoId, base);
    if (!causal || causal.toVersion <= base) return;
    setBaselineVersion(causal.toVersion);
    const unchanged =
      draftTextRef.current === causal.syncedContent &&
      draftPinnedRef.current === causal.syncedPinned &&
      draftAiRefRef.current === causal.syncedAiRef;
    if (unchanged) {
      dirtyRef.current = false;
    }
  }, [assistantId, mode, activeSettledPatch, setBaselineVersion]);
  const unsyncedList = useMemo(() => Object.values(unsyncedDrafts).filter((d) => d.assistantId === assistantId), [unsyncedDrafts, assistantId]);
  const deletedCount = useMemo(() => memos.filter((m) => m.assistantId === assistantId && m.deletedAt != null).length, [memos, assistantId]);
  const hits = useMemo(
    () => searchAssistantMemos(memos, query, { assistantId, deletedOnly: mode.kind === "list" && mode.trash }),
    [memos, query, assistantId, mode],
  );

  const openEditor = useCallback((memoId: string, opts?: { createNew?: boolean }) => {
    const curStore = useMobilePhoneMemos.getState();
    const openOwner = captureMobileMemoOwner(assistantId, propGenUidRef.current);
    editorOwnerRef.current = openOwner;
    const openGen = openOwner.generationUid;
    const openScopeKey = openOwner.scopeKey;
    const curDrafts = curStore.scopeKey === openScopeKey ? curStore.unsyncedDrafts : {};
    editorSessionRef.current += 1;
    if (opts?.createNew) {
      const freshKey = allocateUniqueMobileMemoDraftKey(curDrafts, curStore.scopeKey === openScopeKey ? curStore.graduatedDrafts : {});
      setSaving(false); setDraftText(""); setDraftPinned(false); setDraftAiRef(false);
      dirtyRef.current = false; setBaselineVersion(undefined); editSeqRef.current += 1;
      setShowHistory(false); setShowOptions(false);
      setMode({ kind: "edit", memoId: freshKey, isNew: true });
      return;
    }
    const grad = lookupGraduatedMobileMemoDraft(assistantId, memoId, curDrafts[memoId]?.requestId, openGen);
    const resolvedId = grad ? grad.memoId : memoId;
    const existing = memos.find((m) => m.id === resolvedId) ?? (curStore.scopeKey === openScopeKey ? curStore.memos.find((m) => m.id === resolvedId) : null) ?? grad?.memo ?? null;
    const unsynced = curDrafts[resolvedId] ?? curDrafts[memoId];
    const isNewDraft = !existing && (resolvedId === "new" || resolvedId.startsWith("new#") || resolvedId.startsWith("draft_") || resolvedId.startsWith("archive_copy:"));
    const nextContent = unsynced?.content ?? existing?.content ?? "";
    const nextPinned = unsynced?.pinned ?? existing?.pinned ?? false;
    const nextAiRef = unsynced?.aiReferenceEnabled ?? existing?.aiReferenceEnabled ?? false;
    const rawBase = unsynced?.expectedVersion ?? existing?.version;
    const causal = !isNewDraft && rawBase !== undefined ? lookupSettledMobileMemoPatch(assistantId, resolvedId, rawBase, openGen) : undefined;
    const resolvedBase = causal ? causal.toVersion : rawBase;
    const alreadySyncedByOwnPatch = Boolean(causal && !unsynced && nextContent === causal.syncedContent && nextPinned === causal.syncedPinned && nextAiRef === causal.syncedAiRef);
    const purgedRemote = !isNewDraft && (unsynced?.errorKind === "not_found" || (!existing && curStore.scopeKey === openScopeKey && curStore.loaded && !curStore.error));
    explicitAiSelectedRef.current = false;
    setSaving(false);
    setDraftText(nextContent); setDraftPinned(nextPinned); setDraftAiRef(purgedRemote ? false : nextAiRef);
    dirtyRef.current = Boolean(unsynced) && !alreadySyncedByOwnPatch;
    setBaselineVersion(resolvedBase); editSeqRef.current += 1; setShowHistory(false); setShowOptions(false);
    setRemoteDeleted(purgedRemote);
    setMode({ kind: "edit", memoId: resolvedId, isNew: isNewDraft });
  }, [assistantId, memos, setBaselineVersion]);

  const appliedInitialMemoRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const resumeId = initialMemoId ?? consumePendingMobileMemoResume(assistantId);
    if (!resumeId || appliedInitialMemoRef.current === resumeId) return;
    appliedInitialMemoRef.current = resumeId;
    const curStore = useMobilePhoneMemos.getState();
    const isDraftKey = resumeId === "new" || resumeId.startsWith("new#") || resumeId.startsWith("draft_") || resumeId.startsWith("archive_copy:") || Boolean(curStore.unsyncedDrafts[resumeId]);
    if (isDraftKey || !loadPromiseRef.current) { openEditor(resumeId); return; }
    const opScopeKey = currentScopeKey;
    void loadPromiseRef.current.then((freshList) => {
      if (!aliveRef.current || assistantIdRef.current !== assistantId || getCurrentMobileMemoScopeKey(assistantId) !== opScopeKey) return;
      if (freshList !== null && !freshList.some((m) => m.id === resumeId && m.deletedAt == null)) {
        emitScopedFeedback(assistantId, opScopeKey, "原备忘录已不存在或已在另一端删除", false);
        return;
      }
      openEditor(resumeId);
    });
  }, [assistantId, currentScopeKey, initialMemoId, openEditor, emitScopedFeedback]);

  const persistEditor = useCallback(async (opts?: { silentEmpty?: boolean; stayInEditor?: boolean; forceDirty?: boolean }): Promise<boolean> => {
    const curMode = modeRef.current;
    if (curMode.kind !== "edit") return true;
    const raw = draftTextRef.current;
    const pinned = draftPinnedRef.current;
    const aiRef = draftAiRefRef.current;
    const opOwner = editorOwnerRef.current;
    const { assistantId: opAssistant, generationUid: opGenUid, scopeKey: opScopeKey } = opOwner;
    const viewerOwner = { server: opOwner.server, deviceId: opOwner.deviceId };
    const sessionAtSubmit = editorSessionRef.current;
    const submittedEditSeq = editSeqRef.current;
    const curStore = useMobilePhoneMemos.getState();
    const scopeDrafts = curStore.scopeKey === opScopeKey ? curStore.unsyncedDrafts : {};
    const scopeMemos = curStore.scopeKey === opScopeKey ? curStore.memos : [];
    const gradAtSubmit = curMode.isNew ? lookupGraduatedMobileMemoDraft(opAssistant, curMode.memoId, scopeDrafts[curMode.memoId]?.requestId, opGenUid, viewerOwner) : undefined;
    const effectiveMode: Mode = gradAtSubmit ? { kind: "edit", memoId: gradAtSubmit.memoId, isNew: false } : curMode;
    const curMemo = effectiveMode.isNew ? null : (scopeMemos.find((m) => m.id === effectiveMode.memoId) ?? gradAtSubmit?.memo ?? null);
    const curUnsynced = scopeDrafts[effectiveMode.memoId] ?? scopeDrafts[curMode.memoId];

    if (!raw.trim()) {
      if (effectiveMode.isNew) {
        await clearMobileUnsyncedMemoDraft(opAssistant, effectiveMode.memoId, undefined, opGenUid, viewerOwner);
        return true;
      }
      if (!opts?.silentEmpty) onStatusHintRef.current?.("内容不能为空，已保留原记录");
      return false;
    }

    const rawExpected = curUnsynced?.expectedVersion ?? openedVersionRef.current ?? curMemo?.version;
    const causalAtSubmit = !effectiveMode.isNew && rawExpected !== undefined
      ? lookupSettledMobileMemoPatch(opAssistant, effectiveMode.memoId, rawExpected, opGenUid, viewerOwner)
      : undefined;
    const expectedVersion = causalAtSubmit ? causalAtSubmit.toVersion : rawExpected;
    const matchesCausal = Boolean(
      causalAtSubmit &&
      raw === causalAtSubmit.syncedContent &&
      pinned === causalAtSubmit.syncedPinned &&
      aiRef === causalAtSubmit.syncedAiRef,
    );

    if (!effectiveMode.isNew && !curUnsynced && ((!dirtyRef.current && !opts?.forceDirty) || matchesCausal || Boolean(gradAtSubmit && curMemo && raw === curMemo.content && pinned === curMemo.pinned && aiRef === curMemo.aiReferenceEnabled))) {
      if (gradAtSubmit && curMemo) {
        modeRef.current = effectiveMode;
        setBaselineVersion(curMemo.version);
        dirtyRef.current = false;
        setMode(effectiveMode);
      } else if (causalAtSubmit) {
        setBaselineVersion(causalAtSubmit.toVersion);
        dirtyRef.current = false;
      }
      return true;
    }

    if (!effectiveMode.isNew && (remoteDeleted || curUnsynced?.errorKind === "not_found")) {
      if (saveAsInFlightRef.current === `${opScopeKey}\0${effectiveMode.memoId}`) return true;
      const msg = "原备忘录已在另一端永久删除，已保留本地草稿，不会自动新建；如需保存请点「另存为新备忘录」";
      const unchangedPurged = Boolean(curUnsynced && curUnsynced.errorKind === "not_found" && curUnsynced.content === raw && Boolean(curUnsynced.pinned) === pinned);
      if (!unchangedPurged) {
        await saveMobileUnsyncedMemoDraft(opAssistant, { targetId: effectiveMode.memoId, content: raw, pinned, aiReferenceEnabled: aiRef, expectedVersion, stageOnly: false, error: msg, errorKind: "not_found" }, opGenUid, viewerOwner);
      }
      onStatusHintRef.current?.(msg);
      return true;
    }

    setSaving(true);
    try {
      const res = effectiveMode.isNew
        ? await createMobilePhoneMemo(opAssistant, { content: raw, pinned, aiReferenceEnabled: aiRef, draftKey: effectiveMode.memoId, generationUid: opGenUid, owner: viewerOwner, fetchImpl })
        : await updateMobilePhoneMemo(opAssistant, effectiveMode.memoId, { content: raw, pinned, aiReferenceEnabled: aiRef, expectedVersion, generationUid: opGenUid, owner: viewerOwner, fetchImpl });

      const stillSameSession = aliveRef.current && assistantIdRef.current === opAssistant && editorSessionRef.current === sessionAtSubmit && getCurrentMobileMemoScopeKey(opAssistant, propGenUidRef.current) === opScopeKey;
      if (!stillSameSession) return res.ok;

      const changedDuringFlight = editSeqRef.current !== submittedEditSeq && (draftTextRef.current !== raw || draftPinnedRef.current !== pinned || draftAiRefRef.current !== aiRef);
      if (!res.ok) {
        if (deleteRequestedTargetRef.current !== curMode.memoId) onStatusHintRef.current?.(res.error);
        const isPurgedErr = "errorKind" in res && res.errorKind === "not_found";
        if (isPurgedErr) setRemoteDeleted(true);
        const migrated = "migratedTargetId" in res && typeof res.migratedTargetId === "string" ? res.migratedTargetId : undefined;
        const nextTargetId = migrated ?? curMode.memoId;
        if (migrated) { setMode({ kind: "edit", memoId: migrated, isNew: false }); dirtyRef.current = false; }
        if (changedDuringFlight && draftTextRef.current.trim()) {
          await saveMobileUnsyncedMemoDraft(opAssistant, { targetId: nextTargetId, content: draftTextRef.current, pinned: draftPinnedRef.current, aiReferenceEnabled: draftAiRefRef.current, expectedVersion, error: res.error, ...(isPurgedErr ? { errorKind: "not_found" as const } : {}) }, opGenUid, viewerOwner);
        }
        return false;
      }

      setBaselineVersion(res.memo.version);
      if (curMode.isNew) {
        await clearMobileUnsyncedMemoDraft(opAssistant, curMode.memoId, undefined, opGenUid, viewerOwner);
        setMode({ kind: "edit", memoId: res.memo.id, isNew: false });
      }
      if (changedDuringFlight && draftTextRef.current.trim()) {
        dirtyRef.current = true;
        await saveMobileUnsyncedMemoDraft(opAssistant, {
          targetId: res.memo.id,
          content: draftTextRef.current,
          pinned: draftPinnedRef.current,
          aiReferenceEnabled: draftAiRefRef.current,
          expectedVersion: res.memo.version,
          error: "有未保存的新修改，请重新同步",
        }, opGenUid, viewerOwner);
        return false;
      }
      dirtyRef.current = false;
      return true;
    } finally {
      if (aliveRef.current && assistantIdRef.current === opAssistant && editorSessionRef.current === sessionAtSubmit) {
        setSaving(false);
      }
    }
  }, [fetchImpl, setBaselineVersion]);
  const persistEditorRef = useRef(persistEditor);
  persistEditorRef.current = persistEditor;

  const handleBackFromEditor = useCallback(async () => {
    const curMode = modeRef.current;
    if (curMode.kind === "edit" && curMode.isNew && !draftTextRef.current.trim()) {
      editorSessionRef.current += 1;
      setMode({ kind: "list", trash: false });
      const opOwner = editorOwnerRef.current;
      void clearMobileUnsyncedMemoDraft(opOwner.assistantId, curMode.memoId, undefined, opOwner.generationUid, { server: opOwner.server, deviceId: opOwner.deviceId });
      return;
    }
    const startSession = editorSessionRef.current;
    const startEditSeq = editSeqRef.current;
    const ok = await persistEditor({ silentEmpty: true });
    if (!aliveRef.current || editorSessionRef.current !== startSession) return;
    // If user typed newer text while the save was in flight, stay in editor with the preserved text.
    if (!ok && editSeqRef.current !== startEditSeq && draftTextRef.current.trim()) return;
    editorSessionRef.current += 1;
    setSaving(false);
    setMode({ kind: "list", trash: false });
  }, [persistEditor]);

  useLayoutEffect(() => {
    if (!onRegisterBackHandler) return;
    onRegisterBackHandler(() => {
      const cur = modeRef.current;
      if (cur.kind === "edit") {
        void handleBackFromEditor();
        return true;
      }
      if (cur.trash) {
        setMode({ kind: "list", trash: false });
        return true;
      }
      return false;
    });
    return () => onRegisterBackHandler(null);
  }, [onRegisterBackHandler, handleBackFromEditor]);

  // Unmount durability is handled cleanly in the [assistantId, propGenUid, currentScopeKey] effect cleanup above.

  const handleDiscardDraft = useCallback(async (draft: MobileUnsyncedMemoDraft) => {
    const opAssistant = assistantIdRef.current;
    const opScopeKey = getCurrentMobileMemoScopeKey(opAssistant);
    const isNewSlot = draft.targetId === "new" || draft.targetId.startsWith("new#") || draft.targetId.startsWith("draft_") || draft.targetId.startsWith("archive_copy:") || draft.submittedContent !== undefined;
    if (!isNewSlot) {
      await clearMobileUnsyncedMemoDraft(opAssistant, draft.targetId);
      emitScopedFeedback(opAssistant, opScopeKey, "已删除本地未同步草稿", false);
      return;
    }
    const res = await cancelOrDeleteNewMobilePhoneMemo(opAssistant, draft.targetId, fetchImpl);
    if (!aliveRef.current || assistantIdRef.current !== opAssistant || getCurrentMobileMemoScopeKey(opAssistant) !== opScopeKey) return;
    if (!res.ok) {
      emitScopedFeedback(opAssistant, opScopeKey, res.error || "未能确认删除结果，请核对最新列表", true);
      void loadMobilePhoneMemos(opAssistant, { silent: true, fetchImpl });
      return;
    }
    emitScopedFeedback(opAssistant, opScopeKey, res.deleted ? "已移至最近删除" : "已删除本地未同步草稿", false);
  }, [emitScopedFeedback, fetchImpl]);

  const handleRestoreDeleted = useCallback(async (item: AssistantMemoRecord) => {
    const opAssistant = assistantIdRef.current;
    const opScopeKey = getCurrentMobileMemoScopeKey(opAssistant);
    const res = await restoreDeletedMobilePhoneMemo(opAssistant, item.id, item.version, fetchImpl);
    if (res.ok) emitScopedFeedback(opAssistant, opScopeKey, "已恢复到备忘录", false);
    else {
      emitScopedFeedback(opAssistant, opScopeKey, res.error || "恢复失败", true);
      void loadMobilePhoneMemos(opAssistant, { silent: true, fetchImpl });
    }
  }, [emitScopedFeedback, fetchImpl]);

  const handlePurgeDeleted = useCallback(async (item: AssistantMemoRecord, expectedVersion: number) => {
    const opAssistant = assistantIdRef.current;
    const opScopeKey = getCurrentMobileMemoScopeKey(opAssistant);
    const res = await deleteMobilePhoneMemo(opAssistant, item.id, true, expectedVersion, fetchImpl);
    if (res.ok) emitScopedFeedback(opAssistant, opScopeKey, "已永久删除这条备忘录及历史", false);
    else {
      emitScopedFeedback(opAssistant, opScopeKey, res.error || "未能确认永久删除结果，请核对最新列表", true);
      void loadMobilePhoneMemos(opAssistant, { silent: true, fetchImpl });
    }
  }, [emitScopedFeedback, fetchImpl]);

  const handleSaveAsNewMemo = useCallback(async () => {
    const curMode = modeRef.current;
    if (curMode.kind !== "edit") return;
    const raw = draftTextRef.current;
    if (!raw.trim()) return;
    const opOwner = editorOwnerRef.current;
    const { assistantId: opAssistant, generationUid: opGenUid, scopeKey: opScopeKey } = opOwner;
    const viewerOwner = { server: opOwner.server, deviceId: opOwner.deviceId };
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
      const res = await createMobilePhoneMemo(opAssistant, { content: raw, pinned: pinnedAtSubmit, aiReferenceEnabled: wantAiRef, draftKey: oldTargetId, preserveErrorKind: "not_found", generationUid: opGenUid, owner: viewerOwner, fetchImpl });
      const stillSameSession = aliveRef.current && assistantIdRef.current === opAssistant && editorSessionRef.current === sessionAtSubmit && getCurrentMobileMemoScopeKey(opAssistant, propGenUidRef.current) === opScopeKey;
      if (!stillSameSession) return;
      if (!res.ok) { onStatusHintRef.current?.(res.error); return; }
      const changedDuringFlight = editSeqRef.current !== submittedEditSeq && (draftTextRef.current !== raw || draftPinnedRef.current !== pinnedAtSubmit || (explicitAiSelectedRef.current && draftAiRefRef.current !== wantAiRef));
      const nextMode: Mode = { kind: "edit", memoId: res.memo.id, isNew: false };
      modeRef.current = nextMode; setBaselineVersion(res.memo.version); setRemoteDeleted(false); setMode(nextMode);
      if (changedDuringFlight && draftTextRef.current.trim()) {
        dirtyRef.current = true;
        await saveMobileUnsyncedMemoDraft(opAssistant, { targetId: res.memo.id, content: draftTextRef.current, pinned: draftPinnedRef.current, aiReferenceEnabled: explicitAiSelectedRef.current ? draftAiRefRef.current : res.memo.aiReferenceEnabled, expectedVersion: res.memo.version, stageOnly: true, error: "" }, opGenUid, viewerOwner);
      } else {
        setDraftAiRef(res.memo.aiReferenceEnabled); dirtyRef.current = false;
        emitScopedFeedback(opAssistant, opScopeKey, res.memo.aiReferenceEnabled ? "已另存为新备忘录" : "已另存为新备忘录（默认关闭助理参考，需要时可手动开启）", false);
      }
    } finally {
      if (saveAsInFlightRef.current === flightKey) saveAsInFlightRef.current = null;
      if (aliveRef.current && assistantIdRef.current === opAssistant && editorSessionRef.current === sessionAtSubmit) setSaving(false);
    }
  }, [emitScopedFeedback, fetchImpl, setBaselineVersion]);

  if (mode.kind === "edit" && editorOwnerRef.current.scopeKey === currentScopeKey) {
    const checklist = draftText.split("\n").map((line, idx) => ({ line, idx, todo: /^\s*[-*]\s*\[[ xX]\]/.test(line), done: /^\s*[-*]\s*\[[xX]\]/.test(line) })).filter((x) => x.todo);
    const remoteAhead = Boolean(activeMemo && openedVersion !== undefined && activeMemo.version > openedVersion);
    const showUnsyncedErrorBanner = Boolean(
      activeUnsynced && (activeUnsynced.persistedLocally === false || (!activeUnsynced.stageOnly && Boolean(activeUnsynced.error))),
    );
    const isPurgedRemote = Boolean(!mode.isNew && (activeUnsynced?.errorKind === "not_found" || (!activeMemo && remoteDeleted)));
    const syncLabel = saving ? "保存中…" : isPurgedRemote ? "原件已删 · 本地保留" : activeUnsynced?.persistedLocally === false ? "本地存储已满" : showUnsyncedErrorBanner ? "未同步" : activeUnsynced?.stageOnly ? "本地暂存" : remoteAhead && activeMemo ? `v${openedVersion} · 远端已更新 v${activeMemo.version}` : activeMemo ? `v${activeMemo.version}` : "自动保存";
    const editorScopedNotice =
      actionNotice && actionNotice.scopeKey === currentScopeKey && actionNotice.assistantId === assistantId
        ? actionNotice
        : null;
    return (
      <View testID="mobile-phone-memo-editor" style={[styles.root, { backgroundColor: skin.screen }]}>
        <View style={[styles.topBar, { borderBottomColor: skin.line, backgroundColor: skin.surfaceSoft }]}>
          <Pressable testID="mobile-phone-memo-back" accessibilityRole="button" onPress={() => void handleBackFromEditor()} style={styles.backBtn}>
            <MaterialCommunityIcons name="arrow-left" size={16} color={skin.ink} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.ink }}>返回</Text>
          </Pressable>
          <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 11.5, color: skin.muted }}>
            {syncLabel}
          </Text>
          <View style={styles.toolRow}>
            <Pressable testID="mobile-phone-memo-pin" accessibilityLabel="置顶" onPress={() => { dirtyRef.current = true; editSeqRef.current += 1; const next = !draftPinnedRef.current; draftPinnedRef.current = next; setDraftPinned(next); }} style={styles.iconBtn}>
              <MaterialCommunityIcons name={draftPinned ? "pin" : "pin-outline"} size={16} color={draftPinned ? skin.online : skin.muted} />
            </Pressable>
            <Pressable testID="mobile-phone-memo-checklist" accessibilityLabel="插入清单" onPress={() => { dirtyRef.current = true; editSeqRef.current += 1; const prev = draftTextRef.current; const next = prev && !prev.endsWith("\n") ? `${prev}\n- [ ] ` : `${prev}- [ ] `; draftTextRef.current = next; setDraftText(next); }} style={styles.iconBtn}>
              <MaterialCommunityIcons name="checkbox-marked-outline" size={16} color={skin.muted} />
            </Pressable>
            {checklist.length > 0 ? (
              <Pressable testID="mobile-phone-memo-checklist-mode" accessibilityLabel={checklistView ? "编辑原文" : "清单勾选"} onPress={() => setChecklistView((v) => !v)} style={[styles.miniBtn, { borderColor: skin.line }]}>
                <Text style={{ fontSize: 11, color: skin.ink }}>{checklistView ? "原文" : `勾选 ${checklist.filter((c) => c.done).length}/${checklist.length}`}</Text>
              </Pressable>
            ) : null}
            {activeMemo && activeMemo.previousVersions.length > 0 ? (
              <Pressable testID="mobile-phone-memo-history" accessibilityLabel="历史版本" onPress={() => { setShowHistory((v) => !v); setShowOptions(false); }} style={styles.iconBtn}>
                <MaterialCommunityIcons name="history" size={16} color={showHistory ? skin.online : skin.muted} />
              </Pressable>
            ) : null}
            <Pressable testID="mobile-phone-memo-options" accessibilityLabel="助理参考" onPress={() => { setShowOptions((v) => !v); setShowHistory(false); }} style={styles.iconBtn}>
              <MaterialCommunityIcons name="star-four-points-outline" size={16} color={draftAiRef ? skin.online : skin.muted} />
            </Pressable>
            <Pressable testID="mobile-phone-memo-delete" accessibilityLabel="删除" onPress={async () => {
              const curMode = modeRef.current;
              if (curMode.kind !== "edit") return;
              const opAssistant = assistantIdRef.current;
              const opScopeKey = getCurrentMobileMemoScopeKey(opAssistant);
              const flightKey = `${opScopeKey}\0${curMode.memoId}`;
              if (deleteInFlightRef.current === flightKey) return;
              deleteInFlightRef.current = flightKey;
              deleteRequestedTargetRef.current = curMode.memoId;
              const startSession = editorSessionRef.current;
              const isSameScope = () => aliveRef.current && assistantIdRef.current === opAssistant && getCurrentMobileMemoScopeKey(opAssistant) === opScopeKey;
              try {
                if (curMode.isNew) {
                  setSaving(true);
                  const res = await cancelOrDeleteNewMobilePhoneMemo(opAssistant, curMode.memoId, fetchImpl);
                  if (!isSameScope()) return;
                  const sameEditor = editorSessionRef.current === startSession;
                  if (sameEditor) setSaving(false);
                  if (!res.ok) {
                    emitScopedFeedback(opAssistant, opScopeKey, res.error || "未能确认删除结果，请核对最新列表", true);
                    void loadMobilePhoneMemos(opAssistant, { silent: true, fetchImpl });
                    if (sameEditor) {
                      if (res.memo) { setBaselineVersion(res.memo.version); setMode({ kind: "edit", memoId: res.memo.id, isNew: false }); }
                      else if (res.migratedTargetId) { setMode({ kind: "edit", memoId: res.migratedTargetId, isNew: false }); }
                    }
                    return;
                  }
                  if (res.deleted) emitScopedFeedback(opAssistant, opScopeKey, "已移至最近删除", false);
                  if (sameEditor) { editorSessionRef.current += 1; setMode({ kind: "list", trash: false }); }
                  return;
                }
                const seenVersion = activeUnsynced?.expectedVersion ?? openedVersionRef.current ?? activeMemo?.version;
                let deleteVersion = seenVersion;
                const hasUnsaved = Boolean(
                  activeMemo &&
                  (dirtyRef.current || activeUnsynced) &&
                  draftTextRef.current.trim() &&
                  (draftTextRef.current !== activeMemo.content || draftPinnedRef.current !== activeMemo.pinned || draftAiRefRef.current !== activeMemo.aiReferenceEnabled),
                );
                if (hasUnsaved && activeMemo) {
                  const saved = await updateMobilePhoneMemo(opAssistant, curMode.memoId, {
                    content: draftTextRef.current, pinned: draftPinnedRef.current, aiReferenceEnabled: draftAiRefRef.current, expectedVersion: seenVersion, fetchImpl,
                  });
                  if (!isSameScope()) return;
                  if (!saved.ok) {
                    emitScopedFeedback(opAssistant, opScopeKey, `删除前未能保存新修改：${saved.error}`, true);
                    return;
                  }
                  deleteVersion = saved.memo.version;
                  setBaselineVersion(saved.memo.version);
                  dirtyRef.current = false;
                }
                const res = await deleteMobilePhoneMemo(opAssistant, curMode.memoId, false, deleteVersion, fetchImpl);
                if (!isSameScope()) return;
                if (!res.ok) {
                  emitScopedFeedback(opAssistant, opScopeKey, res.error || "未能确认删除结果，请核对最新列表", true);
                  void loadMobilePhoneMemos(opAssistant, { silent: true, fetchImpl });
                  return;
                }
                emitScopedFeedback(opAssistant, opScopeKey, "已移至最近删除", false);
                if (editorSessionRef.current === startSession) { editorSessionRef.current += 1; setMode({ kind: "list", trash: false }); }
              } finally {
                if (deleteInFlightRef.current === flightKey) deleteInFlightRef.current = null;
                if (deleteRequestedTargetRef.current === curMode.memoId) deleteRequestedTargetRef.current = null;
              }
            }} style={styles.iconBtn}>
              <MaterialCommunityIcons name="trash-can-outline" size={16} color={skin.muted} />
            </Pressable>
          </View>
        </View>

        {isPurgedRemote ? (
          <View testID="mobile-phone-memo-remote-deleted-banner" style={[styles.banner, { borderColor: skin.line, backgroundColor: skin.approvalSoft }]}>
            <Text style={{ fontSize: 11.5, color: skin.ink, flex: 1 }}>原备忘录已在另一端永久删除，已保留本地草稿，不会自动新建</Text>
            <Pressable testID="mobile-phone-memo-save-as-new" disabled={saving} onPress={() => void handleSaveAsNewMemo()} style={[styles.miniBtn, { borderColor: skin.line, opacity: saving ? 0.5 : 1 }]}>
              <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: skin.ink }}>另存为新备忘录</Text>
            </Pressable>
          </View>
        ) : showUnsyncedErrorBanner && activeUnsynced ? (
          <View style={[styles.banner, { backgroundColor: skin.approvalSoft, borderBottomColor: skin.line }]}>
            <Text style={{ flex: 1, fontSize: 11.5, color: skin.ink }}>
              {activeUnsynced.persistedLocally === false ? "本地存储空间不足，刷新页面将丢失，请立即复制备份" : activeUnsynced.error}
            </Text>
            <Pressable testID="mobile-phone-memo-retry-sync" onPress={() => void persistEditor({ stayInEditor: true })} style={[styles.miniBtn, { borderColor: skin.line }]}>
              <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: skin.ink }}>重试同步</Text>
            </Pressable>
          </View>
        ) : remoteAhead && activeMemo ? (
          <View style={[styles.banner, { backgroundColor: skin.approvalSoft, borderBottomColor: skin.line }]}>
            <Text style={{ flex: 1, fontSize: 11.5, color: skin.ink }}>另一端已更新至 v{activeMemo.version}，请先查看最新内容</Text>
            <Pressable testID="mobile-phone-memo-load-latest" onPress={async () => {
              if (dirtyRef.current && draftTextRef.current.trim() && draftTextRef.current !== activeMemo.content) {
                await saveMobileUnsyncedMemoDraft(assistantId, { targetId: `backup:${activeMemo.id}:${Date.now()}`, content: draftTextRef.current, pinned: draftPinnedRef.current, aiReferenceEnabled: draftAiRefRef.current, expectedVersion: openedVersionRef.current, error: `查看 v${activeMemo.version} 前的本地备份` });
              }
              setDraftText(activeMemo.content); setDraftPinned(activeMemo.pinned); setDraftAiRef(activeMemo.aiReferenceEnabled);
              setBaselineVersion(activeMemo.version); dirtyRef.current = false;
            }} style={[styles.miniBtn, { borderColor: skin.line }]}>
              <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: skin.ink }}>查看最新</Text>
            </Pressable>
          </View>
        ) : null}

        {editorScopedNotice ? (
          <View testID="mobile-phone-memo-action-notice" style={[styles.banner, { backgroundColor: skin.surfaceSoft, borderBottomColor: skin.line }]}>
            <Text style={{ flex: 1, fontSize: 11.5, color: skin.ink }}>{editorScopedNotice.text}</Text>
            <Pressable accessibilityLabel="关闭提示" onPress={() => setActionNotice(null)} style={[styles.miniBtn, { borderColor: skin.line }]}>
              <Text style={{ fontSize: 11, color: skin.muted }}>关闭</Text>
            </Pressable>
          </View>
        ) : null}

        {showOptions ? (
          <View style={[styles.panel, { backgroundColor: skin.surfaceSoft, borderBottomColor: skin.line }]}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>允许{assistantName}参考</Text>
                <Text style={{ fontSize: 11, color: skin.muted }}>默认关闭；开启后仅供{assistantName}决策前参考，不会自动群发或执行</Text>
              </View>
              <Pressable
                testID="mobile-phone-memo-ai-ref-switch"
                accessibilityRole="switch"
                accessibilityState={{ checked: draftAiRef }}
                onPress={() => { explicitAiSelectedRef.current = true; dirtyRef.current = true; editSeqRef.current += 1; const next = !draftAiRefRef.current; draftAiRefRef.current = next; setDraftAiRef(next); }}
                style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 12, borderWidth: 1, borderColor: draftAiRef ? skin.online : skin.line, backgroundColor: draftAiRef ? skin.onlineSoft : skin.screen }}
              >
                <Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: draftAiRef ? skin.online : skin.muted }}>{draftAiRef ? "已开启" : "已关闭"}</Text>
              </Pressable>
            </View>
            {onOpenAdvancedMemories ? (
              <Pressable testID="mobile-phone-memo-open-mesh" onPress={() => onOpenAdvancedMemories({ assistantId, assistantName, memoId: mode.memoId })} style={[styles.miniBtn, { borderColor: skin.line, alignSelf: "flex-start", marginTop: 8, flexDirection: "row", alignItems: "center", gap: 4 }]}>
                <MaterialCommunityIcons name="brain" size={13} color={skin.muted} />
                <Text style={{ fontSize: 11.5, color: skin.ink }}>查看助理记忆</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {showHistory && activeMemo ? (
          <View style={[styles.panel, { backgroundColor: skin.surfaceSoft, borderBottomColor: skin.line, gap: 6 }]}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.ink }}>改前历史版本（恢复前自动备份当前未保存修改）</Text>
            {activeMemo.previousVersions.slice().reverse().map((rev) => (
              <View key={rev.version} style={[styles.histRow, { borderColor: skin.line, backgroundColor: skin.screen }]}>
                <Text numberOfLines={2} style={{ flex: 1, fontSize: 11.5, color: skin.ink }}>v{rev.version} · {rev.content.replace(/\s+/g, " ").slice(0, 56)}</Text>
                <Pressable onPress={async () => {
                  const seenVersion = activeUnsynced?.expectedVersion ?? openedVersionRef.current ?? activeMemo.version;
                  const localText = draftTextRef.current;
                  if (dirtyRef.current && localText.trim() && localText !== activeMemo.content) {
                    await saveMobileUnsyncedMemoDraft(assistantId, {
                      targetId: `backup:${activeMemo.id}:${Date.now()}`,
                      content: localText,
                      pinned: draftPinnedRef.current,
                      aiReferenceEnabled: draftAiRefRef.current,
                      expectedVersion: seenVersion,
                      error: `恢复第 ${rev.version} 版前的本地草稿备份`,
                    });
                  }
                  const res = await restoreMobilePhoneMemoVersion(assistantId, activeMemo.id, rev.version, seenVersion, fetchImpl);
                  if (res.ok) {
                    setDraftText(res.memo.content);
                    setBaselineVersion(res.memo.version);
                    dirtyRef.current = false;
                    setShowHistory(false);
                    onStatusHint?.(`已恢复第 ${rev.version} 版`);
                  } else onStatusHint?.(res.error);
                }} style={[styles.miniBtn, { borderColor: skin.line }]}>
                  <Text style={{ fontSize: 11, color: skin.ink }}>恢复</Text>
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}

        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, paddingBottom: 120 }} keyboardShouldPersistTaps="handled">
          {checklistView && checklist.length > 0 ? (
            <View testID="mobile-phone-memo-checklist-interactive" style={{ gap: 8 }}>
              {draftText.split("\n").map((line, idx) => {
                const m = line.match(/^(\s*[-*]\s*\[)([ xX])(\]\s*)(.*)$/);
                const setLine = (nextLine: string) => {
                  const arr = draftTextRef.current.split("\n");
                  arr[idx] = nextLine;
                  const next = arr.join("\n");
                  dirtyRef.current = true; editSeqRef.current += 1; draftTextRef.current = next; setDraftText(next);
                };
                if (!m) {
                  return <TextInput key={idx} value={line} onChangeText={setLine} style={{ fontSize: 14, lineHeight: 22, color: skin.ink, fontFamily: fonts.body, paddingVertical: 2 }} />;
                }
                const done = m[2]!.toLowerCase() === "x";
                return (
                  <View key={idx} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: done }} onPress={() => { dirtyRef.current = true; editSeqRef.current += 1; setDraftText((p) => { const n = toggleMemoChecklistLine(p, idx); draftTextRef.current = n; return n; }); }}>
                      <MaterialCommunityIcons name={done ? "checkbox-marked" : "checkbox-blank-outline"} size={18} color={done ? skin.online : skin.muted} />
                    </Pressable>
                    <TextInput value={m[4] ?? ""} onChangeText={(t) => setLine(`${m[1]}${m[2]}${m[3]}${t}`)} placeholder="待办项" placeholderTextColor={skin.muted}
                      style={{ flex: 1, fontSize: 14, lineHeight: 22, color: done ? skin.muted : skin.ink, textDecorationLine: done ? "line-through" : "none", fontFamily: fonts.body, paddingVertical: 2 }} />
                  </View>
                );
              })}
            </View>
          ) : (
            <TextInput
              testID="mobile-phone-memo-input"
              multiline
              textAlignVertical="top"
              value={draftText}
              onChangeText={(t) => {
                draftTextRef.current = t; dirtyRef.current = true; editSeqRef.current += 1; setDraftText(t);
                const cur = modeRef.current;
                if (cur.kind === "edit" && saveAsInFlightRef.current === `${editorOwnerRef.current.scopeKey}\0${cur.memoId}` && t.trim()) {
                  const opOwner = editorOwnerRef.current;
                  void saveMobileUnsyncedMemoDraft(opOwner.assistantId, { targetId: cur.memoId, content: t, pinned: draftPinnedRef.current, aiReferenceEnabled: draftAiRefRef.current, errorKind: "not_found", stageOnly: true, error: "" }, opOwner.generationUid, { server: opOwner.server, deviceId: opOwner.deviceId });
                }
              }}
              placeholder="直接写下来，第一行自动作为标题…\n返回即自动保存，保留原始符号与换行"
              placeholderTextColor={skin.muted}
              style={{ minHeight: 220, fontSize: 14, lineHeight: 22, color: skin.ink, fontFamily: fonts.body }}
            />
          )}
        </ScrollView>
      </View>
    );
  }

  return (
    <MobilePhoneMemoList
      assistantId={assistantId} assistantName={assistantName} scopeKey={currentScopeKey} generationUid={propGenUid} fetchImpl={fetchImpl} skin={skin}
      inTrash={mode.kind === "list" && mode.trash} query={query} loaded={loaded} loading={loading} error={error} actionNotice={actionNotice} unsyncedList={unsyncedList}
      deletedCount={deletedCount} hits={hits} onBackToPhone={onBackToPhone}
      onQueryChange={(next) => { setQuery(next); setSavedMobileMemoSearchQuery(assistantId, next, propGenUid); }}
      onToggleTrash={(next) => setMode({ kind: "list", trash: next })} onOpenAdvancedMemories={onOpenAdvancedMemories}
      onOpenEditor={openEditor} onRetryLoad={() => void loadMobilePhoneMemos(assistantId, { fetchImpl, generationUid: propGenUid })}
      onDismissNotice={() => setActionNotice(null)} onDiscardDraft={handleDiscardDraft} onRestoreDeleted={handleRestoreDeleted} onPurgeDeleted={handlePurgeDeleted}
      onLoadArchived={() => fetchMobileArchivedGenerationMemos(assistantId, propGenUid, fetchImpl)}
      onCopyArchived={(memo) => copyMobileArchivedMemoToCurrent(assistantId, memo, propGenUid, fetchImpl)}
    />
  );
});

const styles = StyleSheet.create({
  root: { flex: 1 },
  topBar: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderBottomWidth: 1 },
  backBtn: { flexDirection: "row", alignItems: "center", gap: 3, paddingVertical: 4, paddingHorizontal: 6 },
  toolRow: { flexDirection: "row", alignItems: "center", gap: 2 },
  iconBtn: { width: 30, height: 30, alignItems: "center", justifyContent: "center", borderRadius: 8 },
  banner: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 6, borderBottomWidth: 1 },
  panel: { paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: 1 },
  histRow: { flexDirection: "row", alignItems: "center", gap: 8, padding: 8, borderRadius: 8, borderWidth: 1 },
  miniBtn: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 7, borderWidth: 1 },
});
