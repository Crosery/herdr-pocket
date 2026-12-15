import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import type { AssistantSettings, AssistantState } from "@herdr-pocket/protocol";
import {
  applyAssistantState,
  applySyncedAppearanceSettings,
  assistantStore,
  flushPendingAppearanceSync,
  getLocalAppearanceSyncSeq,
  loadAssistant,
  onAssistantFrame,
} from "../src/lib/assistant.ts";
import {
  assistantAvatarStore,
  setAssistantAvatarId,
  setAssistantCustomName,
} from "../src/lib/assistantAvatarStore.ts";
import { mockApi } from "../src/lib/mock.ts";
import { settingsStore, updateSettings } from "../src/lib/store.ts";

const ORIGINAL_FETCH = globalThis.fetch;

interface RecordedRequest {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

function makeJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeAssistantState(settings: AssistantSettings): AssistantState {
  return {
    items: [],
    busy: false,
    ready: true,
    voice: false,
    model: "demo-model",
    reminders: [],
    settings,
  };
}

function resetLocalState(): void {
  globalThis.fetch = ORIGINAL_FETCH;
  settingsStore.set({ server: null });
  setAssistantAvatarId("xiaoyang", { fromRemote: true });
  setAssistantCustomName("", { fromRemote: true });
  updateSettings({ statusIndicatorSkin: "equalizer" }, { fromRemote: true });
}

describe("Desktop & HarmonyOS global instant appearance sync (avatarId, customName, statusIndicatorSkin)", () => {
  afterEach(() => {
    resetLocalState();
  });

  test("local avatar, status skin, and customName changes push outbound POST /v1/assistant/settings cleanly", async () => {
    const requests: RecordedRequest[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const body =
        typeof init?.body === "string" && init.body
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : null;
      requests.push({ url, method, body });
      return makeJsonResponse({ confirm: "never", ...(body ?? {}) });
    }) as typeof fetch;

    settingsStore.set({ server: "https://sync.example.test" });

    // 1. Avatar click -> immediate 0ms POST
    setAssistantAvatarId("kuro-cat");
    assert.equal(assistantAvatarStore.get().avatarId, "kuro-cat");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.method, "POST");
    assert.ok(requests[0]?.url.endsWith("/v1/assistant/settings"));
    assert.deepEqual(requests[0]?.body, { avatarId: "kuro-cat" });

    // 2. Status indicator skin click -> immediate 0ms POST
    updateSettings({ statusIndicatorSkin: "radar" });
    assert.equal(settingsStore.get().statusIndicatorSkin, "radar");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1]?.body, { statusIndicatorSkin: "radar" });

    // 3. Rapid customName typing -> coalesced debounce (1 POST with final value)
    setAssistantCustomName("小");
    setAssistantCustomName("小黑");
    setAssistantCustomName("小黑猫");
    assert.equal(assistantAvatarStore.get().customName, "小黑猫");
    assert.equal(requests.length, 2, "Typing customName should debounce briefly before POST");
    await flushPendingAppearanceSync();
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2]?.body, { customName: "小黑猫" });

    // 4. Empty reset ("") -> immediate 0ms POST
    setAssistantCustomName("");
    assert.equal(assistantAvatarStore.get().customName, "");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(requests.length, 4);
    assert.deepEqual(requests[3]?.body, { customName: "" });

    // 5. Offline failure must never throw or leave unhandled rejection
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    setAssistantAvatarId("panda-ops");
    updateSettings({ statusIndicatorSkin: "arc" });
    assert.equal(assistantAvatarStore.get().avatarId, "panda-ops");
    assert.equal(settingsStore.get().statusIndicatorSkin, "arc");
    await new Promise((r) => setTimeout(r, 15));
  });

  test("inbound assistant_settings WS frame immediately updates all stores with ZERO outbound echo loop", async () => {
    const requests: RecordedRequest[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const body =
        typeof init?.body === "string" && init.body
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : null;
      requests.push({ url, method, body });
      return makeJsonResponse({ confirm: "never" });
    }) as typeof fetch;

    settingsStore.set({ server: "https://sync.example.test" });

    const handled = onAssistantFrame({
      type: "assistant_settings",
      by: "mobile-device-1",
      settings: {
        confirm: "never",
        avatarId: "fox-architect",
        customName: "冷静智囊",
        statusIndicatorSkin: "spark",
      },
    });

    assert.equal(handled, true);
    assert.equal(assistantAvatarStore.get().avatarId, "fox-architect");
    assert.equal(assistantAvatarStore.get().customName, "冷静智囊");
    assert.equal(settingsStore.get().statusIndicatorSkin, "spark");
    assert.equal(assistantStore.get().settings.avatarId, "fox-architect");
    assert.equal(assistantStore.get().settings.customName, "冷静智囊");
    assert.equal(assistantStore.get().settings.statusIndicatorSkin, "spark");

    // Allow microtasks/timers to run — must fire 0 outbound POSTs (zero echo loop!)
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(requests.length, 0, "Inbound WS sync must NEVER trigger an outbound POST echo");

    // Remote customName reset ("") clears local nickname cleanly without echo
    onAssistantFrame({
      type: "assistant_settings",
      settings: {
        confirm: "never",
        avatarId: "unknown-future-avatar",
        customName: "",
        statusIndicatorSkin: "beacon",
      },
    });
    assert.equal(
      assistantAvatarStore.get().avatarId,
      "fox-architect",
      "Unknown future avatarId must not reset current valid avatar",
    );
    assert.equal(assistantAvatarStore.get().customName, "");
    assert.equal(settingsStore.get().statusIndicatorSkin, "beacon");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(requests.length, 0);
  });

  test("stale in-flight GET /v1/assistant never clobbers a newer local selection, while fresh WS frame applies immediately", async () => {
    let resolveStaleGet!: (res: Response) => void;
    const postBodies: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.endsWith("/v1/assistant")) {
        return await new Promise<Response>((resolve) => {
          resolveStaleGet = resolve;
        });
      }
      const body =
        typeof init?.body === "string" && init.body
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      postBodies.push(body);
      return makeJsonResponse({ confirm: "never", ...body });
    }) as typeof fetch;

    settingsStore.set({ server: "https://sync.example.test" });

    // Start slow GET /v1/assistant BEFORE user clicks locally
    const seqBeforeGet = getLocalAppearanceSyncSeq();
    const loadPromise = loadAssistant({ force: true });

    // Wait a tick so fetch() is registered
    await new Promise((r) => setTimeout(r, 10));

    // User clicks new avatar + status skin + custom name locally while GET is in-flight
    setAssistantAvatarId("panda-ops");
    updateSettings({ statusIndicatorSkin: "sector" });
    setAssistantCustomName("值守熊猫", { immediate: true });
    assert.ok(getLocalAppearanceSyncSeq() > seqBeforeGet);

    // Now the stale GET resolves with old server appearance
    resolveStaleGet(
      makeJsonResponse(
        makeAssistantState({
          confirm: "never",
          avatarId: "xiaoyang",
          customName: "旧名字",
          statusIndicatorSkin: "equalizer",
        }),
      ),
    );
    await loadPromise;

    // Stale GET MUST NOT clobber newer local clicks!
    assert.equal(assistantAvatarStore.get().avatarId, "panda-ops");
    assert.equal(assistantAvatarStore.get().customName, "值守熊猫");
    assert.equal(settingsStore.get().statusIndicatorSkin, "sector");
    assert.ok(postBodies.some((b) => b.avatarId === "panda-ops"));
    assert.ok(postBodies.some((b) => b.statusIndicatorSkin === "sector"));
    assert.ok(postBodies.some((b) => b.customName === "值守熊猫"));

    // Direct helper check: explicit startedAppearanceSeq < localAppearanceSyncSeq is fenced out
    const acceptedStale = applySyncedAppearanceSettings(
      { confirm: "never", avatarId: "kuro-cat", statusIndicatorSkin: "arc" },
      { fromWs: false, startedAppearanceSeq: seqBeforeGet },
    );
    assert.equal(acceptedStale, false);
    assert.equal(assistantAvatarStore.get().avatarId, "panda-ops");

    // Fresh WS assistant_settings frame DOES apply immediately
    onAssistantFrame({
      type: "assistant_settings",
      settings: {
        confirm: "never",
        avatarId: "shiba-dev",
        customName: "柴宝",
        statusIndicatorSkin: "beacon",
      },
    });
    assert.equal(assistantAvatarStore.get().avatarId, "shiba-dev");
    assert.equal(assistantAvatarStore.get().customName, "柴宝");
    assert.equal(settingsStore.get().statusIndicatorSkin, "beacon");

    // Non-stale GET (startedAppearanceSeq === current seq) DOES hydrate appearance cleanly
    const currentSeq = getLocalAppearanceSyncSeq();
    applyAssistantState(
      makeAssistantState({
        confirm: "never",
        avatarId: "xiaoyang-color",
        customName: "绵绵",
        statusIndicatorSkin: "radar",
      }),
      { startedAppearanceSeq: currentSeq, server: "https://sync.example.test" },
    );
    assert.equal(assistantAvatarStore.get().avatarId, "xiaoyang-color");
    assert.equal(assistantAvatarStore.get().customName, "绵绵");
    assert.equal(settingsStore.get().statusIndicatorSkin, "radar");
  });

  test("mockApi persists and returns avatarId, customName, and statusIndicatorSkin in demo mode", () => {
    const saved = mockApi.saveAssistantSettings({
      avatarId: "kuro-cat",
      customName: "小黑猫",
      statusIndicatorSkin: "radar",
    });
    assert.equal(saved.avatarId, "kuro-cat");
    assert.equal(saved.customName, "小黑猫");
    assert.equal(saved.statusIndicatorSkin, "radar");

    const fromState = mockApi.assistantState();
    assert.equal(fromState.settings?.avatarId, "kuro-cat");
    assert.equal(fromState.settings?.customName, "小黑猫");
    assert.equal(fromState.settings?.statusIndicatorSkin, "radar");

    // Cleanly reset mock appearance fields
    mockApi.saveAssistantSettings({
      avatarId: "xiaoyang",
      customName: "",
      statusIndicatorSkin: "equalizer",
    });
  });
});
