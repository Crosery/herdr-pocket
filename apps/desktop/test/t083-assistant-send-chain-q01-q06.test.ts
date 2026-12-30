import test from "node:test";
import assert from "node:assert/strict";
import { ASSISTANT_QUEUE_LIMITS, FAILED_ASSISTANT_ITEM_PREFIX, LEGACY_ASSISTANT_MAX_TEXT_CHARS, RELAY_ASSISTANT_SEND_CAPABILITIES, type AssistantItem } from "@herdr-pocket/protocol";

const storageMap = new Map<string, string>();
const mockStorage = {
  getItem: (k: string) => storageMap.get(k) ?? null,
  setItem: (k: string, v: string) => { storageMap.set(k, v); },
  removeItem: (k: string) => { storageMap.delete(k); },
  clear: () => { storageMap.clear(); },
  key: (i: number) => [...storageMap.keys()][i] ?? null,
  get length() { return storageMap.size; },
};

Object.defineProperty(globalThis, "localStorage", { value: mockStorage, configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: mockStorage, configurable: true });
Object.defineProperty(globalThis, "window", {
  value: {
    location: { origin: "https://pocket.example.com", href: "https://pocket.example.com/", protocol: "https:" },
    addEventListener: () => {},
    removeEventListener: () => {},
  },
  configurable: true,
});

const { settingsStore } = await import("../src/lib/store.ts");
const {
  applyAssistantState,
  assistantStore,
  dismissFailedAssistantSend,
  getActiveAssistantMaxTextChars,
  onAssistantFrame,
  onAssistantSocketDisconnected,
  resetAssistantThreadFences,
  retryFailedAssistantSend,
  sendToAssistant,
  stopAssistantTurn,
} = await import("../src/lib/assistant.ts");
const { readMainDraftAttachments, writeMainDraftAttachments } = await import("../src/lib/assistantDraftSession.ts");

const RED_IMG = {
  name: "red.png",
  mime: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP4z8DwHwAFAAH/VscvDQAAAABJRU5ErkJggg==",
};

test("Desktop Q01/Q02/Q03/Q04/Q06: length guard, draft attachment persistence, failed retention, exact clientMessageId, and scoped stop", async () => {
  const origFetch = globalThis.fetch;
  try {
    settingsStore.set({ server: "https://pocket.example.com", deviceId: "paired-a" });
    resetAssistantThreadFences("reset-clear");
    assistantStore.set({ ready: true, loaded: true, items: [], busy: false, busyLabel: null });

    // Q01 + Rolling Upgrade: Unknown / legacy Relay defaults conservatively to 4,000 BEFORE hitting network
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      throw new Error("should not hit network");
    }) as typeof fetch;
    assert.equal(getActiveAssistantMaxTextChars(), LEGACY_ASSISTANT_MAX_TEXT_CHARS);
    const overLegacy = `${"甲".repeat(LEGACY_ASSISTANT_MAX_TEXT_CHARS)}请勿公开。`;
    await assert.rejects(() => sendToAssistant(overLegacy, { images: [RED_IMG] }), /消息内容过长/);
    assert.equal(fetchCount, 0);
    assert.equal(assistantStore.get().items.length, 0);

    // Upgraded Relay advertising sendCapabilities unlocks full 16,000 limit for that server; disconnect resets to 4,000
    applyAssistantState({ items: [], busy: false, ready: true, voice: false, reminders: [], sendCapabilities: RELAY_ASSISTANT_SEND_CAPABILITIES });
    assert.equal(getActiveAssistantMaxTextChars(), ASSISTANT_QUEUE_LIMITS.maxTextChars);
    const over = `${"合成文稿。".repeat(ASSISTANT_QUEUE_LIMITS.maxTextChars).slice(0, ASSISTANT_QUEUE_LIMITS.maxTextChars)}请勿公开。`;
    await assert.rejects(() => sendToAssistant(over, { images: [RED_IMG] }), /消息内容过长/);
    assert.equal(fetchCount, 0);
    onAssistantSocketDisconnected();
    assert.equal(getActiveAssistantMaxTextChars(), LEGACY_ASSISTANT_MAX_TEXT_CHARS);
    assert.equal(settingsStore.get().deviceId, "paired-a", "disconnect capability reset must preserve deviceId");

    // Q02: Desktop assistantDraftSession persists staged attachments across reopen and clears on server switch
    const curEpoch = assistantStore.get().resetSeq;
    writeMainDraftAttachments(curEpoch, [{ id: "att-1", kind: "image", name: "red.png", mime: "image/png", uploadImage: RED_IMG }]);
    assert.deepEqual(readMainDraftAttachments().map((a) => a.name), ["red.png"]);
    settingsStore.set({ server: "https://other.example.com", deviceId: "paired-b" });
    assert.deepEqual(readMainDraftAttachments(), []);
    settingsStore.set({ server: "https://pocket.example.com", deviceId: "paired-a" });
    resetAssistantThreadFences("reset-clear");
    assistantStore.set({ ready: true, loaded: true, items: [], busy: false, busyLabel: null });

    // Q03: WS/GET with identical text + same filename red.png from ANOTHER clientMessageId MUST NOT swallow error
    const pendingPosts: Array<{ body: Record<string, unknown>; resolve: (v: Response) => void; reject: (e: Error) => void }> = [];
    const postedStops: Array<Record<string, unknown>> = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith("/v1/assistant/stop")) {
        postedStops.push(body);
        return Promise.resolve(new Response(JSON.stringify({ ok: true, stopped: true }), { status: 200 }));
      }
      return new Promise<Response>((resolve, reject) => {
        pendingPosts.push({ body, resolve, reject });
      });
    }) as typeof fetch;

    let deliveredLaterCalls = 0;
    const p1 = sendToAssistant("请把图里的内容整理成三行", {
      images: [RED_IMG],
      onFailedDelivery: () => "restored",
      onDeliveredLater: () => { deliveredLaterCalls += 1; },
    });
    assert.equal(pendingPosts.length, 1);
    const cid1 = String(pendingPosts[0]!.body.clientMessageId);
    assert.ok(cid1.length > 0);

    // Foreign client delivers identical text + same filename red.png with DIFFERENT clientMessageId
    const foreignItem: AssistantItem = {
      id: "u-foreign-1",
      ts: Date.now(),
      role: "user",
      text: "请把图里的内容整理成三行",
      clientMessageId: "cid-foreign-b",
      attachments: [{ id: "att-b", kind: "image", name: "red.png", mime: "image/png", size: 70 }],
    };
    onAssistantFrame({ type: "assistant_item", item: foreignItem });
    pendingPosts[0]!.reject(new Error("simulated network fail"));
    await assert.rejects(() => p1, /连不上|simulated network fail/);

    // Q04: Subsequent GET carrying cid1 clears untouched rolled-back draft via onDeliveredLater
    applyAssistantState({
      items: [foreignItem, { id: "u-own-1", ts: Date.now() + 1, role: "user", text: "请把图里的内容整理成三行", clientMessageId: cid1 }],
      busy: false,
      ready: true,
      voice: false,
      reminders: [],
      sendCapabilities: RELAY_ASSISTANT_SEND_CAPABILITIES,
    });
    assert.equal(deliveredLaterCalls, 1, "GET confirming cid1 MUST trigger onDeliveredLater to clear stale draft");

    // Q02 late-error: when composer was edited, failed send is retained in thread across GET and retriable with same clientMessageId
    const p2 = sendToAssistant("甲稿独立保留", {
      images: [RED_IMG],
      onFailedDelivery: () => "retain",
    });
    const cid2 = String(pendingPosts[1]!.body.clientMessageId);
    pendingPosts[1]!.reject(new Error("offline"));
    await assert.rejects(() => p2, /连不上|offline/);
    const failedItem = assistantStore.get().items.find((it) => it.id.startsWith(FAILED_ASSISTANT_ITEM_PREFIX));
    assert.ok(failedItem && failedItem.error === true && failedItem.text === "甲稿独立保留");

    // GET refresh preserves retained failed item
    applyAssistantState({ items: [foreignItem], busy: false, ready: true, voice: false, reminders: [], sendCapabilities: RELAY_ASSISTANT_SEND_CAPABILITIES });
    assert.ok(assistantStore.get().items.some((it) => it.id === failedItem.id));

    // Retrying failed item reuses the EXACT same clientMessageId
    const pRetry = retryFailedAssistantSend(failedItem.id);
    assert.equal(pendingPosts[2]!.body.clientMessageId, cid2);
    pendingPosts[2]!.resolve(new Response(JSON.stringify({ item: { id: "u-retried-2", ts: Date.now() + 2, role: "user", text: "甲稿独立保留", clientMessageId: cid2 } }), { status: 200 }));
    await pRetry;
    assert.equal(assistantStore.get().items.some((it) => it.id.startsWith(FAILED_ASSISTANT_ITEM_PREFIX)), false);
    dismissFailedAssistantSend("nonexistent");

    // Q06: stopAssistantTurn carries targetClientMessageId + targetItemId AND stopped-accepted-then-http-lost does NOT throw
    const p3 = sendToAssistant("甲稿已收后点停", { images: [RED_IMG] });
    const cid3 = String(pendingPosts[3]!.body.clientMessageId);
    onAssistantFrame({ type: "assistant_item", item: { id: "u-3", ts: Date.now() + 3, role: "user", text: "甲稿已收后点停", clientMessageId: cid3 } });
    await stopAssistantTurn();
    assert.equal(postedStops.at(-1)?.targetClientMessageId, cid3);
    assert.equal(postedStops.at(-1)?.targetItemId, "u-3");
    pendingPosts[3]!.reject(new Error("http dropped after stop"));
    await p3; // MUST resolve cleanly without throwing or rolling back!

    // Rolling mixed-version (legacy Relay without scopedStop / clientMessageId idempotency):
    // 1. Legacy stop blocks follow-up send until stop settles; disconnect/failure releases boundedly with notStoppedYet
    applyAssistantState({ items: [], busy: true, ready: true, voice: false, reminders: [] }); // no sendCapabilities => legacy
    let resolveStop!: (r: Response) => void;
    let legacyGets = 0;
    let legacyGetMode: "fail" | "delivered" | "empty" = "fail";
    let legacyPosts = 0;
    const legacyPostCids: string[] = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/assistant/stop")) {
        return new Promise<Response>((resolve) => { resolveStop = resolve; });
      }
      if (url.endsWith("/v1/assistant")) {
        legacyGets += 1;
        if (legacyGetMode === "fail") return Promise.reject(new Error("offline"));
        const items: AssistantItem[] = legacyGetMode === "delivered"
          ? [{ id: "u-legacy-1", ts: Date.now() + 10, role: "user", text: "请看这张图片。", attachments: [{ id: "a1", kind: "image", name: "样稿.gif", mime: "image/gif", size: 43 }] }]
          : [];
        return Promise.resolve(new Response(JSON.stringify({ items, busy: false, ready: true, voice: false, reminders: [] }), { status: 200 }));
      }
      legacyPosts += 1;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      legacyPostCids.push(String(body.clientMessageId ?? ""));
      return Promise.reject(new Error("ack lost"));
    }) as typeof fetch;

    const legacyStopP = stopAssistantTurn();
    assert.equal(assistantStore.get().busy, true, "legacy stop MUST NOT prematurely release busy before confirmation");
    onAssistantSocketDisconnected();
    await assert.rejects(() => sendToAssistant("乙稿禁止抢跑"), /旧版中继确认停止/);
    assert.equal(legacyPosts, 0, "follow-up send MUST NOT fire while legacy unscoped stop is in flight");
    resolveStop(new Response(JSON.stringify({ ok: true, stopped: true }), { status: 200 }));
    const stopRes = await legacyStopP;
    assert.equal(stopRes.stopped, true);
    assert.equal(assistantStore.get().busy, false);

    // 1b. Legacy stop rejection MUST reject with visible unconfirmed error and keep busy truthful until server settles
    applyAssistantState({ items: [], busy: true, ready: true, voice: false, reminders: [] });
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).endsWith("/v1/assistant/stop")) return Promise.reject(new Error("连接已中断"));
      return Promise.reject(new Error("ack lost"));
    }) as typeof fetch;
    await assert.rejects(() => stopAssistantTurn(), /未获旧版中继确认/);
    assert.equal(assistantStore.get().busy, true, "unconfirmed legacy stop MUST keep busy truthful");
    applyAssistantState({ items: [{ id: "a-still-ran", ts: Date.now() + 50, role: "assistant", text: "已整理目录。" }], busy: false, ready: true, voice: false, reminders: [] });
    assert.equal(assistantStore.get().busy, false);
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/assistant/stop")) return new Promise<Response>((resolve) => { resolveStop = resolve; });
      if (url.endsWith("/v1/assistant")) {
        legacyGets += 1;
        if (legacyGetMode === "fail") return Promise.reject(new Error("offline"));
        const items: AssistantItem[] = legacyGetMode === "delivered"
          ? [{ id: "u-legacy-1", ts: Date.now() + 10, role: "user", text: "请看这张图片。", attachments: [{ id: "a1", kind: "image", name: "样稿.gif", mime: "image/gif", size: 43 }] }]
          : [];
        return Promise.resolve(new Response(JSON.stringify({ items, busy: false, ready: true, voice: false, reminders: [] }), { status: 200 }));
      }
      legacyPosts += 1;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      legacyPostCids.push(String(body.clientMessageId ?? ""));
      return Promise.reject(new Error("ack lost"));
    }) as typeof fetch;

    // 2. Legacy retry without idempotency MUST read back GET /v1/assistant first; uncertain GET failure refuses blind POST
    const gif = (rgb: string) => ({
      name: "样稿.gif", mime: "image/gif",
      data: Buffer.from(`47494638396101000100810000000000ffffff${rgb}00000021f90400000000002c00000000010001000002025401003b`, "hex").toString("base64"),
    });
    const redGif = gif("ff0000"), blueGif = gif("0000ff");
    await assert.rejects(() => sendToAssistant("请看这张图片。", { images: [redGif] }), /连不上|ack lost/);
    assert.equal(legacyPosts, 1);

    // Retry while GET fails -> MUST refuse blind POST (legacyPosts remains 1!)
    legacyGetMode = "fail";
    await assert.rejects(() => sendToAssistant("请看这张图片。", { images: [redGif] }), /暂缓重发/);
    assert.equal(legacyGets, 1);
    assert.equal(legacyPosts, 1);

    // Retry when GET confirms legacy Relay already stored it -> reconciles cleanly with 0 duplicate POST!
    legacyGetMode = "delivered";
    await sendToAssistant("请看这张图片。", { images: [redGif] });
    assert.equal(legacyGets, 2);
    assert.equal(legacyPosts, 1, "already-delivered legacy retry MUST NOT issue a second POST");

    // Swapping red GIF for same-name same-length blue GIF is a NEW message -> new clientMessageId & immediate POST
    await assert.rejects(() => sendToAssistant("请看这张图片。", { images: [redGif] }), /连不上|ack lost/);
    await assert.rejects(() => sendToAssistant("请看这张图片。", { images: [blueGif] }), /连不上|ack lost/);
    assert.notEqual(legacyPostCids.at(-1), legacyPostCids.at(-2), "same-name different-color GIF MUST use fresh clientMessageId");
  } finally {
    globalThis.fetch = origFetch;
  }
});
