import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantItem } from "@herdr-pocket/protocol";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

const STATE_KEY = "__HP_T077_RETRY_RESILIENCE_STATE__";

type StubState = {
  assistantPosts: Array<{ path: string; body: Record<string, unknown> }>;
  assistantHandler: (path: string, opts: { body: Record<string, unknown> }) => Promise<unknown>;
  changeConfigCalls: unknown[];
  syncCalls: string[];
  assistantStore: { busy: boolean; busyLabel: string | null };
  collabRooms: Array<Record<string, unknown>>;
};

function createState(): StubState {
  return {
    assistantPosts: [],
    assistantHandler: async () => ({ item: { id: "u-new" } }),
    changeConfigCalls: [],
    syncCalls: [],
    assistantStore: { busy: false, busyLabel: null },
    collabRooms: [],
  };
}

const g = globalThis as Record<string, unknown>;
g[STATE_KEY] = createState();

installMobileTsxHooks({
  namespace: "t077-mobile-retry-resilience",
  stubs: {
    "react-native-reanimated":
      "export const Easing = { bezier: () => (t) => t, inOut: (f) => f, out: (f) => f, in: (f) => f, cubic: (t) => t, quad: (t) => t, linear: (t) => t }; export default {};",
    "react-native": "export const Platform = { OS: 'ios', select: (m) => m.ios ?? m.default }; export default {};",
    "./auth": "export async function loadToken() { return 'test-token'; }",
    "./mock": "export function isMockServer() { return false; } export const mockAssistant = { say() {} };",
    "./store": "export const useSettings = { getState: () => ({ server: 'https://pocket.example.com' }) };",
    "./assistantConfig": `
      const S = () => globalThis[${JSON.stringify(STATE_KEY)}];
      export async function changeConfig(patch) { S().changeConfigCalls.push(patch); }
      export function providerName(p, fallback) { return p?.label || fallback; }
    `,
    "./assistant": `
      const S = () => globalThis[${JSON.stringify(STATE_KEY)}];
      export async function assistantRequest(path, opts) {
        S().assistantPosts.push({ path, body: opts?.body ?? {} });
        return await S().assistantHandler(path, opts);
      }
      export function buildMobileAssistantSourceDeviceHint() { return { viewerPlatform: "mobile" }; }
      export const useAssistant = {
        getState: () => S().assistantStore,
        setState: (patch) => {
          const cur = S().assistantStore;
          S().assistantStore = { ...cur, ...(typeof patch === "function" ? patch(cur) : patch) };
        },
      };
    `,
    "./mobileBotCollaborationClient": `
      const S = () => globalThis[${JSON.stringify(STATE_KEY)}];
      let seq = 0;
      export function createMobileBotRoomMessageRequestId(roomId) { return "req-" + roomId + "-" + (++seq); }
      export function isMobileBotRoomStopped(r) {
        return Boolean(r && typeof r.stoppedThroughSequence === "number" && r.stoppedThroughSequence > 0 && r.stoppedThroughSequence >= (r.sequence ?? 0));
      }
      export function normalizeBotRoom(raw) { return raw && typeof raw === "object" ? { ...raw } : null; }
      export function isStaleMobileRoomMetadata(prev, inc) {
        if (!prev) return false;
        const ps = prev.sequence ?? 0, is = inc.sequence ?? 0;
        if (is < ps) return true;
        const pst = prev.stoppedThroughSequence ?? 0, ist = inc.stoppedThroughSequence ?? 0;
        if (ist < pst) return true;
        if (prev.runRevision !== undefined && inc.runRevision !== undefined && inc.runRevision < prev.runRevision) return true;
        return false;
      }
      export function startMobileBotRoomMessageSync(id) { S().syncCalls.push(id); }
      export const useMobileBotCollaboration = {
        getState: () => ({ rooms: S().collabRooms }),
        setState: (patch) => {
          const cur = { rooms: S().collabRooms };
          const next = typeof patch === "function" ? patch(cur) : patch;
          if (next && Array.isArray(next.rooms)) S().collabRooms = next.rooms;
        },
      };
    `,
  },
});

const recovery = await import("../src/lib/mobileChatRecoveryAndDate.ts");

function resetAll(): StubState {
  const fresh = createState();
  g[STATE_KEY] = fresh;
  recovery.resetMobileRetryGuards();
  return fresh;
}

describe("t077 T-13 mobile retry resilience (Main Assistant + Collaboration Rooms)", () => {
  test("Main Assistant: media, imageOnly, removedReceipt, otherTurnBusy, disconnect, doubleTap, tapAfter200", async () => {
    const img = { id: "img0", kind: "image" as const, name: "shot.png", mime: "image/png", size: 1024, width: 20, height: 20 };
    const textOld: AssistantItem = { id: "u-old", ts: 1, role: "user", text: "上一条：请解释日历" };
    const textNow: AssistantItem = { id: "u-now", ts: 2, role: "user", text: "解释新功能" };
    const withPhoto: AssistantItem = { id: "u-photo", ts: 3, role: "user", text: "请分析这张截图", attachments: [img] };
    const photoOnly: AssistantItem = { id: "u-only", ts: 4, role: "user", text: "", attachments: [img] };
    const failed: AssistantItem = { id: "f-1", ts: 5, role: "assistant", text: "请求失败", error: true };

    // 1. removedReceipt -> returns null, 0 posts
    assert.equal(recovery.findRetrySourcePromptForAssistantItem([textOld, withPhoto], failed.id), null);

    // 2. imageOnly -> stops at photoOnly (hasAttachments=true), NEVER walks back to textOld
    const imgOnlySrc = recovery.findRetrySourcePromptForAssistantItem([textOld, photoOnly, failed], failed.id);
    assert.ok(imgOnlySrc);
    assert.equal(imgOnlySrc.userItemId, "u-only");
    assert.equal(imgOnlySrc.hasAttachments, true);
    assert.equal(imgOnlySrc.promptText, "");

    // 3. media -> refuses silently dropping image (posts === 0)
    const stMedia = resetAll();
    const mediaSrc = recovery.findRetrySourcePromptForAssistantItem([withPhoto, failed], failed.id);
    assert.ok(mediaSrc?.hasAttachments);
    const mediaRes = await recovery.retryMainAssistantTurn({
      targetItemId: failed.id,
      promptText: mediaSrc!.promptText,
      attachments: mediaSrc!.attachments,
      hasAttachments: mediaSrc!.hasAttachments,
    });
    assert.equal(mediaRes.ok, false);
    assert.equal(stMedia.assistantPosts.length, 0);

    // 4. otherTurnBusy -> refuses interrupting an unrelated active turn
    const stBusy = resetAll();
    stBusy.assistantStore = { busy: true, busyLabel: "正在处理另一条请求" };
    const busyRes = await recovery.retryMainAssistantTurn({ targetItemId: failed.id, promptText: textNow.text });
    assert.equal(busyRes.ok, false);
    assert.equal(stBusy.assistantPosts.length, 0);

    // 5. disconnect after server acceptance -> second tap must NOT double-POST
    const stDisc = resetAll();
    stDisc.assistantHandler = async () => {
      throw new Error("synthetic disconnect after server acceptance");
    };
    const rDisc1 = await recovery.retryMainAssistantTurn({ targetItemId: failed.id, promptText: textNow.text });
    assert.equal(rDisc1.ok, false);
    const rDisc2 = await recovery.retryMainAssistantTurn({ targetItemId: failed.id, promptText: textNow.text });
    assert.equal(rDisc2.ok, false);
    assert.equal("deduplicated" in rDisc2 && rDisc2.deduplicated, true);
    assert.equal(stDisc.assistantPosts.length, 1);

    // 6. tapAfter200 -> second tap after 200 acceptance must NOT double-POST
    const stAfter = resetAll();
    const rOk1 = await recovery.retryMainAssistantTurn({ targetItemId: failed.id, promptText: textNow.text });
    assert.equal(rOk1.ok, true);
    const rOk2 = await recovery.retryMainAssistantTurn({ targetItemId: failed.id, promptText: textNow.text });
    assert.equal(rOk2.ok, false);
    assert.equal("deduplicated" in rOk2 && rOk2.deduplicated, true);
    assert.equal(stAfter.assistantPosts.length, 1);

    // 7. doubleTap while in-flight -> deduplicated
    const stDouble = resetAll();
    let release!: () => void;
    stDouble.assistantHandler = () => new Promise((resolve) => { release = () => resolve({ item: { id: "u-ok" } }); });
    const p1 = recovery.retryMainAssistantTurn({ targetItemId: failed.id, promptText: textNow.text });
    const p2 = recovery.retryMainAssistantTurn({ targetItemId: failed.id, promptText: textNow.text });
    const r2 = await p2;
    assert.equal(r2.ok, false);
    assert.equal("deduplicated" in r2 && r2.deduplicated, true);
    release();
    const r1 = await p1;
    assert.equal(r1.ok, true);
    assert.equal(stDouble.assistantPosts.length, 1);
  });

  test("Main Assistant stop classification: empty stop receipt and structured stopped partial drafts", () => {
    assert.equal(
      recovery.classifyMobileReplyOutcome({ role: "assistant", text: "已停止当前回复。", streaming: false }).kind,
      "stopped",
    );
    assert.equal(
      recovery.classifyMobileReplyOutcome({ role: "assistant", text: "整理到一半", streaming: false, stopped: true }).kind,
      "stopped",
    );
    assert.equal(
      recovery.classifyMobileReplyOutcome({ role: "assistant", text: "整理到一半", streaming: false, stopReason: "user_stopped" }).kind,
      "stopped",
    );
    assert.equal(
      recovery.classifyMobileReplyOutcome({ role: "assistant", text: "整理到一半", streaming: false, failureCode: "stopped" }).kind,
      "stopped",
    );
    assert.equal(
      recovery.classifyMobileReplyOutcome({ role: "assistant", text: "正常的完整回复内容", streaming: false }).kind,
      "ok",
    );
  });

  test("Collaboration Rooms: legacy draft safety, lostReplay requestId reuse, monotonic ACK guard, missingAnchor, direct revision PATCH & group guard", async () => {
    // 1. Legacy draft safety: empty allows prefill; pre-existing draft, late edit, and room switch all block prefill
    const vRef = { current: 0 };
    const rRef: { current: string | null } = { current: "room1" };
    assert.equal(
      recovery.canSafelyPrefillMobileRoomDraft({ versionRef: vRef, activeRoomIdRef: rRef, originRoomId: "room1", originVersion: 0 }),
      true,
    );
    // Pre-existing unsent draft
    vRef.current += 1;
    recovery.recordMobileRoomDraftText(vRef, "未发草稿");
    assert.equal(
      recovery.canSafelyPrefillMobileRoomDraft({ versionRef: vRef, activeRoomIdRef: rRef, originRoomId: "room1", originVersion: 1 }),
      false,
    );
    // Cleared back to empty, then late edit while in-flight
    vRef.current += 1;
    recovery.recordMobileRoomDraftText(vRef, "");
    const originVer = vRef.current;
    vRef.current += 1;
    recovery.recordMobileRoomDraftText(vRef, "后来写的新草稿");
    assert.equal(
      recovery.canSafelyPrefillMobileRoomDraft({ versionRef: vRef, activeRoomIdRef: rRef, originRoomId: "room1", originVersion: originVer }),
      false,
    );
    // Switched room while in-flight (even with empty draft)
    vRef.current += 1;
    recovery.recordMobileRoomDraftText(vRef, "");
    const verBeforeSwitch = vRef.current;
    rRef.current = "room2";
    assert.equal(
      recovery.canSafelyPrefillMobileRoomDraft({ versionRef: vRef, activeRoomIdRef: rRef, originRoomId: "room1", originVersion: verBeforeSwitch }),
      false,
    );

    // 2. lostReplay: unknown delivery reuses exact same requestId across retries
    resetAll();
    const sentIds: string[] = [];
    const failingFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentIds.push(JSON.parse(String(init?.body ?? "{}")).requestId);
      throw new Error("synthetic delivery unknown");
    }) as typeof fetch;
    await recovery.retryMobileBotRoomMessage("room1", { messageId: "q1", runId: "run1", fallbackPrompt: "原提问", fetchImpl: failingFetch });
    await recovery.retryMobileBotRoomMessage("room1", { messageId: "q1", runId: "run1", fallbackPrompt: "原提问", fetchImpl: failingFetch });
    assert.equal(sentIds.length, 2);
    assert.equal(new Set(sentIds).size, 1, "unknown-delivery retry must reuse exact same requestId");

    // 3. Monotonic room ACK guard: late 202 receipt never reverts answered / stopped / newRun room metadata
    const baseRoom = { roomId: "room1", kind: "direct", directBotId: "bot1", sequence: 2, runRevision: 2, stoppedThroughSequence: 0, busy: false };
    const staleReceipt = { ...baseRoom, runRevision: 3, busy: true };
    for (const newer of [
      { ...baseRoom, sequence: 3, runRevision: 4, busy: false },
      { ...baseRoom, sequence: 3, runRevision: 4, stoppedThroughSequence: 3, busy: false },
      { ...baseRoom, sequence: 3, runRevision: 5, busy: true },
    ]) {
      const st = resetAll();
      st.collabRooms = [newer];
      const res = await recovery.retryMobileBotRoomMessage("room1", {
        messageId: "q1",
        runId: "run1",
        fallbackPrompt: "原提问",
        fetchImpl: (async () => new Response(JSON.stringify({ room: staleReceipt, runId: "run2" }), { status: 202 })) as typeof fetch,
      });
      assert.equal(res.ok, true);
      assert.deepEqual(st.collabRooms[0], newer, "late retry ACK must never overwrite newer room metadata");
    }

    // 4. missingAnchor: explicit replyToMessageId absent from page returns null (never guesses q2)
    const missingAnchorRes = recovery.findRetrySourceForBotRoomMessage(
      [
        { id: "q2", messageId: "q2", roomId: "room1", sequence: 1, role: "user", text: "另一轮问题", createdAt: 1, ts: 1 },
        { id: "f1", messageId: "f1", roomId: "room1", sequence: 2, role: "system", replyToMessageId: "q1", runId: "run1", runStatus: "failed", text: "失败", createdAt: 2, ts: 2 },
      ],
      { id: "f1", messageId: "f1", roomId: "room1", sequence: 2, role: "system", replyToMessageId: "q1", runId: "run1", runStatus: "failed", text: "失败", createdAt: 2, ts: 2 },
    );
    assert.equal(missingAnchorRes, null);

    // 5. switchModelAndRetryBotRoomMessage: direct room reads revision then PATCHes; group room NEVER calls changeConfig
    resetAll();
    const directCalls: Array<{ method: string; revision: unknown }> = [];
    const directRes = await recovery.switchModelAndRetryBotRoomMessage(
      { roomId: "room1", kind: "direct", directBotId: "bot1" },
      { key: "p:next", kind: "cloud", providerId: "provider", model: "next-model", label: "next-model", subtitle: "Provider", isCurrent: false },
      {
        messageId: "q1",
        runId: "run1",
        fallbackPrompt: "原提问",
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const method = init?.method ?? "GET";
          const body = init?.body ? JSON.parse(String(init.body)) : {};
          directCalls.push({ method, revision: body.revision ?? null });
          if (method === "GET") return new Response(JSON.stringify({ profile: { revision: "r1" } }), { status: 200 });
          if (method === "PATCH") {
            assert.equal(body.revision, "r1", "PATCH must include fetched profile revision");
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response(JSON.stringify({ room: staleReceipt, runId: "run2" }), { status: 202 });
        }) as typeof fetch,
      },
    );
    assert.equal(directRes.ok, true);
    assert.deepEqual(directCalls.map((c) => c.method), ["GET", "PATCH", "POST"]);

    const stGroup = resetAll();
    let groupFetchCount = 0;
    const groupRes = await recovery.switchModelAndRetryBotRoomMessage(
      { roomId: "room-group", kind: "group", directBotId: undefined },
      { key: "p:next", kind: "cloud", providerId: "provider", model: "next-model", label: "next-model", subtitle: "Provider", isCurrent: false },
      {
        messageId: "q1",
        runId: "run1",
        fallbackPrompt: "原提问",
        configModels: [{ provider: "provider", model: "before-model" }],
        fetchImpl: (async () => {
          groupFetchCount += 1;
          return new Response("{}", { status: 403 });
        }) as typeof fetch,
      },
    );
    assert.equal(groupRes.ok, false);
    assert.equal(stGroup.changeConfigCalls.length, 0, "group room must NEVER mutate global main assistant model config");
    assert.equal(groupFetchCount, 0, "group room must reject before sending futile 403 POST");
  });
});
