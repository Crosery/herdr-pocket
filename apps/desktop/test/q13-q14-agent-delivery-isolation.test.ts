import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import {
  CROSS_HOST_WORKSPACE_DROP_ERROR,
  MAX_STASHED_UNSENT_DRAFTS_PER_AGENT,
  canStashUnsentDraftForEdit,
  clearAllStashedUnsentDrafts,
  clearAllSubagentDrafts,
  clearStashedUnsentDraft,
  findCrossHostWorkspaceAttachment,
  getStashedUnsentDrafts,
  getSubagentDraft,
  isStashedDraftSessionMismatch,
  resolveSameHostWorkspaceDropPath,
  runDeliverySignOutCleanups,
  setSubagentDraft,
  subagentDraftScopeKey,
} from "../src/lib/agentDeliveryGuard.ts";
import { runNativeClipboardPaste } from "../src/lib/chatPasteBridge.ts";
import {
  chatQueueStore,
  drainAgentQueueIfReady,
  enqueuePrompt,
  getStashedUnsentDraft,
  interruptAndSendQueuedPrompt,
  popQueuedPromptForEdit,
  popStashedUnsentDraftForEdit,
  resetChatQueueForTest,
  retryFailedSend,
  sendPromptNow,
  stashUnsentDraftForEdit,
  steerQueuedPromptNow,
} from "../src/lib/chatQueue.ts";
import { getComposerDraft, resetComposerDraftsForTest, setComposerDraftText } from "../src/lib/composerDrafts.ts";
import { stageWorkspaceDragItem } from "../src/lib/dropPreview.ts";
import { liveStore } from "../src/lib/store.ts";
import { WORKSPACE_STATE_KEY, flushWorkspaceStateNow, hydrateWorkspaceState, resetWorkspacePersistForTest } from "../src/lib/workspacePersist.ts";

const memStorage = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => memStorage.get(k) ?? null,
  setItem: (k: string, v: string) => { memStorage.set(k, String(v)); },
  removeItem: (k: string) => { memStorage.delete(k); },
  clear: () => { memStorage.clear(); },
};

afterEach(() => {
  resetChatQueueForTest();
  resetComposerDraftsForTest();
  clearAllSubagentDrafts();
  resetWorkspacePersistForTest();
  memStorage.clear();
  liveStore.set({ link: "idle", devices: {}, agents: {}, spaces: {}, pending: [], lastSyncAt: 0 });
});

describe("Q13/Q14 Desktop agent delivery isolation", () => {
  test("C1: cross-host same-name directory workspace drag is rejected as local path & blocked in deliverOutgoing", async () => {
    const wsFromHostA = {
      agentKey: "host-a/hc:1",
      hostId: "host-a",
      relPath: "src/config.ts",
      absPath: "/workspace/demo/src/config.ts",
      name: "config.ts",
      kind: "file" as const,
    };
    assert.equal(resolveSameHostWorkspaceDropPath(wsFromHostA, "host-a"), "/workspace/demo/src/config.ts");
    assert.equal(resolveSameHostWorkspaceDropPath(wsFromHostA, "host-b"), null);

    const stagedCross = stageWorkspaceDragItem(wsFromHostA, "host-b");
    assert.equal(stagedCross.sourceHostId, "host-a");
    assert.equal(findCrossHostWorkspaceAttachment([stagedCross], "host-b")?.id, stagedCross.id);
    assert.equal(findCrossHostWorkspaceAttachment([stagedCross], "host-a"), null);

    const agentB = {
      key: "host-b/hc:1",
      deviceId: "host-b",
      localId: "hc:1",
      source: "hc",
      harness: "claude",
      cwd: "/workspace/demo",
      status: "idle",
    } as Agent;
    const ok = await sendPromptNow(agentB, "仅供演示，请概括标题。", [stagedCross]);
    assert.equal(ok, false);
    const out = chatQueueStore.get().outgoingByAgent[agentB.key]?.[0];
    assert.equal(out?.state, "failed");
    assert.equal(out?.text, "仅供演示，请概括标题。");
    assert.match(out?.error ?? "", /另一台电脑/);

    // Verify TerminalSurface.tsx and AgentsView.tsx both guard cross-host wsItem drops before staging/pasting.
    const termSrc = readFileSync(new URL("../src/components/TerminalSurface.tsx", import.meta.url), "utf8");
    assert.ok(termSrc.includes("resolveSameHostWorkspaceDropPath(wsItem, agent.deviceId)"));
    assert.ok(termSrc.includes("CROSS_HOST_WORKSPACE_DROP_ERROR"));
    const avSrc = readFileSync(new URL("../src/views/AgentsView.tsx", import.meta.url), "utf8");
    assert.ok(avSrc.includes("wsItem.hostId !== agent.deviceId"));
    assert.ok(CROSS_HOST_WORKSPACE_DROP_ERROR.length > 0);
  });

  test("C2: Desktop subagent drafts isolate across hosts and ShellWork/AgentsView pass composite keys", () => {
    const scopeA = subagentDraftScopeKey("host-a/hc:1", "sub-a");
    const scopeB = subagentDraftScopeKey("host-b/hc:1", "sub-b");
    setSubagentDraft(scopeA, "仅供演示，请概括标题。");
    assert.equal(getSubagentDraft(scopeB), "");
    setSubagentDraft(scopeB, "仅供演示，请整理摘要。");
    setSubagentDraft(scopeA, "");
    assert.equal(getSubagentDraft(scopeB), "仅供演示，请整理摘要。");

    const swSrc = readFileSync(new URL("../src/shell/ShellWork.tsx", import.meta.url), "utf8");
    assert.match(swSrc, /<SubagentAsidePanel\s+key=/);
    assert.match(swSrc, /<SubagentComposerBar\s+key=/);
    const avSrc = readFileSync(new URL("../src/views/AgentsView.tsx", import.meta.url), "utf8");
    assert.match(avSrc, /<SubagentComposerBar\s+key=/);
  });

  test("C4: queued prompt pauses with reason & preserves text instead of draining into exited shell or rotated session", async () => {
    const busyA = {
      key: "host-a/hc:1",
      deviceId: "host-a",
      localId: "hc:1",
      source: "hc",
      harness: "claude",
      cwd: "/workspace/demo",
      status: "working",
      sessionKey: "sess-1",
      programPid: 101,
      isShell: false,
      exitedToShell: false,
    } as Agent;
    const queued = enqueuePrompt(busyA, "仅供演示，请概括标题。", []);
    assert.equal(queued.target?.requireAgent, true);
    assert.equal(queued.target?.sessionKey, "sess-1");
    assert.equal(queued.target?.programPid, 101);

    // 1) Exited to shell -> must pause, not drain
    const exitedA = { ...busyA, status: "idle", exitedToShell: true, sessionKey: undefined, programPid: 999 } as Agent;
    liveStore.set({ link: "online", devices: { "host-a": { id: "host-a", name: "A", kind: "host", online: true } }, agents: { "host-a": [exitedA] }, spaces: {}, pending: [], lastSyncAt: Date.now() });
    drainAgentQueueIfReady(exitedA);
    const pausedShell = chatQueueStore.get().queuedByAgent[busyA.key]?.[0];
    assert.equal(pausedShell?.text, "仅供演示，请概括标题。");
    assert.match(pausedShell?.pausedReason ?? "", /命令行|Shell/);
    assert.equal(chatQueueStore.get().outgoingByAgent[busyA.key], undefined);

    // 2) Rotated session/PID -> must pause, not drain
    resetChatQueueForTest();
    enqueuePrompt(busyA, "仅供演示，请整理摘要。", []);
    const rotatedA = { ...busyA, status: "idle", sessionKey: "sess-2", programPid: 202 } as Agent;
    liveStore.set({ link: "online", devices: { "host-a": { id: "host-a", name: "A", kind: "host", online: true } }, agents: { "host-a": [rotatedA] }, spaces: {}, pending: [], lastSyncAt: Date.now() });
    drainAgentQueueIfReady(rotatedA);
    const pausedRot = chatQueueStore.get().queuedByAgent[busyA.key]?.[0];
    assert.equal(pausedRot?.text, "仅供演示，请整理摘要。");
    assert.match(pausedRot?.pausedReason ?? "", /新会话|进程/);
    assert.equal(chatQueueStore.get().outgoingByAgent[busyA.key], undefined);

    // 3) Legacy v29 persisted queue (no target field) -> pauses on hydrate, never auto-drains, retains text
    resetChatQueueForTest();
    resetWorkspacePersistForTest();
    memStorage.set(
      WORKSPACE_STATE_KEY,
      JSON.stringify({
        version: 1,
        updatedAt: Date.now(),
        chatQueue: {
          queuedByAgent: {
            [busyA.key]: [{ id: "q-legacy-1", agentKey: busyA.key, deviceId: busyA.deviceId, text: "仅供演示，请概括标题。", attachments: [], createdAt: Date.now() }],
          },
          outgoingByAgent: {},
        },
      }),
    );
    await hydrateWorkspaceState();
    const idleSame = { ...busyA, status: "idle" } as Agent;
    liveStore.set({ link: "online", devices: { "host-a": { id: "host-a", name: "A", kind: "host", online: true } }, agents: { "host-a": [idleSame] }, spaces: {}, pending: [], lastSyncAt: Date.now() });
    drainAgentQueueIfReady(idleSame);
    const legacyPaused = chatQueueStore.get().queuedByAgent[busyA.key]?.[0];
    assert.equal(legacyPaused?.text, "仅供演示，请概括标题。");
    assert.match(legacyPaused?.pausedReason ?? "", /缺少可验证的原会话标识/);
    assert.equal(chatQueueStore.get().outgoingByAgent[busyA.key], undefined);

    // 4) Transient reconnect missing identity -> waits without permanently pausing, then resumes once when identity returns
    resetChatQueueForTest();
    enqueuePrompt(busyA, "仅供演示，请概括标题。", []);
    const unboundReconnect = { ...busyA, status: "idle", sessionKey: undefined, programPid: undefined } as Agent;
    liveStore.set({ link: "online", devices: { "host-a": { id: "host-a", name: "A", kind: "host", online: true } }, agents: { "host-a": [unboundReconnect] }, spaces: {}, pending: [], lastSyncAt: Date.now() });
    drainAgentQueueIfReady(unboundReconnect);
    const waitingItem = chatQueueStore.get().queuedByAgent[busyA.key]?.[0];
    assert.equal(waitingItem?.text, "仅供演示，请概括标题。");
    assert.equal(waitingItem?.pausedReason, undefined);
    assert.equal(chatQueueStore.get().outgoingByAgent[busyA.key], undefined);

    // Identity restored on next snapshot -> drains once (no duplicate on repeated drain)
    liveStore.set({ link: "online", devices: { "host-a": { id: "host-a", name: "A", kind: "host", online: true } }, agents: { "host-a": [idleSame] }, spaces: {}, pending: [], lastSyncAt: Date.now() });
    drainAgentQueueIfReady(idleSame);
    drainAgentQueueIfReady(idleSame);
    assert.equal(chatQueueStore.get().queuedByAgent[busyA.key], undefined);
    assert.equal(chatQueueStore.get().outgoingByAgent[busyA.key]?.length, 1);
  });

  test("C5: hydrate preserves requireAgent/target and retryFailedSend/interruptAndSendQueuedPrompt block drifted or vanished targets", async () => {
    const agentA = {
      key: "host-a/hc:1",
      deviceId: "host-a",
      localId: "hc:1",
      source: "hc",
      harness: "claude",
      cwd: "/workspace/demo",
      status: "idle",
      sessionKey: "sess-1",
      programPid: 101,
    } as Agent;

    chatQueueStore.set((s) => ({
      ...s,
      outgoingByAgent: {
        [agentA.key]: [
          {
            id: "out-1",
            agentKey: agentA.key,
            deviceId: agentA.deviceId,
            text: "仅供演示，请概括标题。",
            attachments: [],
            attachedCount: 0,
            attachedNames: [],
            ts: Date.now(),
            state: "sending",
            harness: "claude",
            requireAgent: true,
            sessionKey: "sess-1",
            target: { deviceId: "host-a", sessionKey: "sess-1", programPid: 101, harness: "claude", requireAgent: true },
          },
        ],
      },
    }));
    await flushWorkspaceStateNow();
    const persistedRaw = memStorage.get(WORKSPACE_STATE_KEY);
    assert.ok(persistedRaw, "workspace snapshot should persist to localStorage");
    resetChatQueueForTest();
    resetWorkspacePersistForTest();
    memStorage.set(WORKSPACE_STATE_KEY, persistedRaw);
    await hydrateWorkspaceState();
    const restored = chatQueueStore.get().outgoingByAgent[agentA.key]?.[0];
    assert.equal(restored?.requireAgent, true);
    assert.equal(restored?.harness, "claude");
    assert.equal(restored?.target?.sessionKey, "sess-1");
    assert.equal(restored?.target?.programPid, 101);

    // Retry while live agent exited to shell -> must refuse and preserve text
    liveStore.set({
      link: "online",
      devices: { "host-a": { id: "host-a", name: "A", kind: "host", online: true } },
      agents: { "host-a": [{ ...agentA, exitedToShell: true, sessionKey: undefined, programPid: 999 } as Agent] },
      spaces: {},
      pending: [],
      lastSyncAt: Date.now(),
    });
    const retried = await retryFailedSend(restored!.id, agentA.key);
    assert.equal(retried, false);
    const afterRetry = chatQueueStore.get().outgoingByAgent[agentA.key]?.[0];
    assert.equal(afterRetry?.state, "failed");
    assert.equal(afterRetry?.text, "仅供演示，请概括标题。");
    assert.match(afterRetry?.error ?? "", /命令行|Shell/);

    // interruptAndSendQueuedPrompt when host disconnected or agent vanished -> refuses BEFORE popping, preserves queued item & target
    resetChatQueueForTest();
    const q = enqueuePrompt({ ...agentA, status: "working" } as Agent, "仅供演示，请整理摘要。", []);
    liveStore.set({ link: "online", devices: { "host-a": { id: "host-a", name: "A", kind: "host", online: false } }, agents: { "host-a": [] }, spaces: {}, pending: [], lastSyncAt: Date.now() });
    const offlineInt = await interruptAndSendQueuedPrompt({ ...agentA, status: "working" } as Agent, q.id);
    assert.equal(offlineInt, false);
    assert.equal(chatQueueStore.get().outgoingByAgent[agentA.key], undefined);
    assert.equal(chatQueueStore.get().queuedByAgent[agentA.key]?.[0]?.text, "仅供演示，请整理摘要。");
    assert.equal(chatQueueStore.get().queuedByAgent[agentA.key]?.[0]?.target?.sessionKey, "sess-1");

    // Also when host is online but agent vanished -> refuses BEFORE popping despite stale caller agent prop
    liveStore.set({ link: "online", devices: { "host-a": { id: "host-a", name: "A", kind: "host", online: true } }, agents: { "host-a": [] }, spaces: {}, pending: [], lastSyncAt: Date.now() });
    const vanishedInt = await interruptAndSendQueuedPrompt({ ...agentA, status: "working" } as Agent, q.id);
    assert.equal(vanishedInt, false);
    assert.equal(chatQueueStore.get().outgoingByAgent[agentA.key], undefined);
    assert.equal(chatQueueStore.get().queuedByAgent[agentA.key]?.[0]?.text, "仅供演示，请整理摘要。");
  });

  test("C6: runNativeClipboardPaste respects isStale fence and signOut clears drafts + queues", async () => {
    let stale = false;
    let stagedCount = 0;
    let resolveClip!: (items: Array<{ path: string; name: string; isDir: boolean; size: number }>) => void;
    const clipPromise = new Promise<Array<{ path: string; name: string; isDir: boolean; size: number }>>((r) => { resolveClip = r; });
    const p = runNativeClipboardPaste(
      {
        clipboardData: null,
        preventDefault() {},
        agentDeviceId: "host-a",
        existingAttachments: [],
        maxFiles: 6,
        resolveLocalHostId: async () => "host-a",
        readNativeClipboard: () => clipPromise,
        nativeAvailable: () => true,
        isStale: () => stale,
        stageAttachments: () => { stagedCount += 1; },
        handleFiles: async () => {},
      },
      "仅供演示，请概括标题。",
    );
    stale = true;
    resolveClip([{ path: "/workspace/demo/sample.png", name: "sample.png", isDir: false, size: 128 }]);
    await p;
    assert.equal(stagedCount, 0);

    setComposerDraftText("host-a/hc:1", "仅供演示，请概括标题。");
    setSubagentDraft(subagentDraftScopeKey("host-a/hc:1", "sub-a"), "仅供演示，请整理摘要。");
    enqueuePrompt({ key: "host-a/hc:1", deviceId: "host-a" }, "仅供演示，请概括标题。", []);
    runDeliverySignOutCleanups();
    assert.equal(getComposerDraft("host-a/hc:1").text, "");
    assert.equal(getSubagentDraft(subagentDraftScopeKey("host-a/hc:1", "sub-a")), "");
    assert.deepEqual(chatQueueStore.get().queuedByAgent, {});
  });

  test("Q24: editing queued item stashes unsent draft outside send queue (never auto-sends), and steer/interrupt refuse rotated/paused queued items", async () => {
    const busyA = {
      key: "host-a/hc:1",
      deviceId: "host-a",
      localId: "hc:1",
      source: "hc",
      harness: "claude",
      cwd: "/workspace/demo",
      status: "working",
      sessionKey: "sess-1",
      programPid: 101,
    } as Agent;
    const queuedA = enqueuePrompt(busyA, "甲稿，稍后整理。", []);
    const attB = stageWorkspaceDragItem(
      { agentKey: busyA.key, hostId: busyA.deviceId, relPath: "agenda.md", absPath: "/workspace/demo/agenda.md", name: "agenda.md", kind: "file" },
      busyA.deviceId,
    );

    // Editing A while composer has unsent draft B + attachment -> B is stashed outside queuedByAgent, never drained on idle.
    const popped = popQueuedPromptForEdit(busyA.key, queuedA.id);
    assert.equal(popped?.text, "甲稿，稍后整理。");
    stashUnsentDraftForEdit(busyA.key, "乙是未发草稿，请先留在本地。", [attB]);
    assert.equal(chatQueueStore.get().queuedByAgent[busyA.key], undefined);
    const idleA = { ...busyA, status: "idle" } as Agent;
    liveStore.set({ link: "online", devices: { "host-a": { id: "host-a", name: "A", kind: "host", online: true } }, agents: { "host-a": [idleA] }, spaces: {}, pending: [], lastSyncAt: Date.now() });
    drainAgentQueueIfReady(idleA);
    assert.equal(chatQueueStore.get().outgoingByAgent[busyA.key], undefined);
    const restoredB = popStashedUnsentDraftForEdit(busyA.key);
    assert.equal(restoredB?.text, "乙是未发草稿，请先留在本地。");
    assert.equal(restoredB?.attachments.length, 1);
    assert.equal(getStashedUnsentDraft(busyA.key), null);

    // Steer and interrupt on a paused/rotated queued item refuse BEFORE popping, preserve item, never rebind or send.
    const queuedForSteer = enqueuePrompt(busyA, "甲稿，稍后整理。", []);
    const rotated = { ...busyA, status: "idle", sessionKey: "sess-2", programPid: 202 } as Agent;
    liveStore.set({ link: "online", devices: { "host-a": { id: "host-a", name: "A", kind: "host", online: true } }, agents: { "host-a": [rotated] }, spaces: {}, pending: [], lastSyncAt: Date.now() });
    const steered = await steerQueuedPromptNow(rotated, queuedForSteer.id);
    assert.equal(steered, false);
    const interrupted = await interruptAndSendQueuedPrompt({ ...rotated, status: "working" } as Agent, queuedForSteer.id);
    assert.equal(interrupted, false);
    const kept = chatQueueStore.get().queuedByAgent[busyA.key]?.[0];
    assert.equal(kept?.id, queuedForSteer.id);
    assert.equal(kept?.text, "甲稿，稍后整理。");
    assert.equal(kept?.target?.sessionKey, "sess-1");
    assert.match(kept?.pausedReason ?? "", /新会话/);
    assert.equal(chatQueueStore.get().outgoingByAgent[busyA.key], undefined);
  });

  test("Q24b: sequential queue edits preserve earlier unsent draft + attachment in bounded FIFO ring and isolate sessions under same agentKey", () => {
    resetChatQueueForTest();
    clearAllStashedUnsentDrafts();
    const busyA = {
      key: "host-a/hc:1",
      deviceId: "host-a",
      localId: "hc:1",
      source: "hc",
      harness: "claude",
      cwd: "/workspace/demo",
      status: "working",
      sessionKey: "sess-1",
      programPid: 101,
    } as Agent;
    const qa = enqueuePrompt(busyA, "甲稿预约整理。", []);
    const qc = enqueuePrompt(busyA, "丙稿预约整理。", []);
    const att = stageWorkspaceDragItem(
      { agentKey: busyA.key, hostId: "host-a", relPath: "agenda.md", absPath: "/workspace/demo/agenda.md", name: "agenda.md", kind: "file" },
      "host-a",
    );

    const pA = popQueuedPromptForEdit(busyA.key, qa.id);
    assert.equal(pA?.text, "甲稿预约整理。");
    assert.ok(stashUnsentDraftForEdit(busyA.key, "乙是未发草稿，请先留在本地。", [att], busyA.sessionKey));

    const pC = popQueuedPromptForEdit(busyA.key, qc.id);
    assert.equal(pC?.text, "丙稿预约整理。");
    assert.ok(stashUnsentDraftForEdit(busyA.key, pA!.text, pA!.attachments, busyA.sessionKey));
    assert.equal(getStashedUnsentDrafts(busyA.key, "sess-1").length, 2);

    // Same key rotated to sess-2 or exited to shell -> hidden and refuses blind pop while keeping sess-1 drafts intact
    assert.equal(getStashedUnsentDrafts(busyA.key, "sess-2").length, 0);
    assert.equal(getStashedUnsentDrafts(busyA.key, "sess-1", true).length, 0);
    assert.equal(isStashedDraftSessionMismatch(getStashedUnsentDraft(busyA.key), { sessionKey: "sess-2" }), true);
    assert.equal(popStashedUnsentDraftForEdit(busyA.key, { expectedSessionKey: "sess-2" }), null);
    assert.equal(popStashedUnsentDraftForEdit(busyA.key, { exitedToShell: true }), null);

    // Same session restores 乙 (+ attachment) first, then 甲
    const r1 = popStashedUnsentDraftForEdit(busyA.key, { expectedSessionKey: "sess-1" });
    const r2 = popStashedUnsentDraftForEdit(busyA.key, { expectedSessionKey: "sess-1" });
    assert.equal(r1?.text, "乙是未发草稿，请先留在本地。");
    assert.equal(r1?.attachments.length, 1);
    assert.equal(r1?.attachments[0]?.name, "agenda.md");
    assert.equal(r2?.text, "甲稿预约整理。");

    // Bounded capacity refuses overflow without dropping existing drafts
    for (let i = 0; i < MAX_STASHED_UNSENT_DRAFTS_PER_AGENT; i++) {
      assert.ok(stashUnsentDraftForEdit(busyA.key, `草稿 ${i}`, [], "sess-1"));
    }
    assert.equal(canStashUnsentDraftForEdit(busyA.key), false);
    assert.equal(stashUnsentDraftForEdit(busyA.key, "溢出草稿", [], "sess-1"), null);
    assert.equal(getStashedUnsentDrafts(busyA.key, "sess-1")[0]?.text, "草稿 0");
    clearStashedUnsentDraft(busyA.key, { revoke: true });
  });
});
