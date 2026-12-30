import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { SOCIAL_PHONE_PROTOCOL_VERSION } from "@herdr-pocket/protocol";
import {
  applySocialPhoneLiveEvent,
  assistantPhoneStore,
  completeAssistantPhoneReceiptHold,
  getAssistantPhoneTraces,
  resetAssistantPhoneSession,
  selectAssistantPhoneIdentity,
  shouldAutoExpandPhoneForActivity,
  type AssistantPhoneLiveActivity,
  type AssistantPhoneWakeGuards,
} from "../src/lib/assistantPhoneState.ts";
import { clearSocialPhoneUnsupported, loadSocialPhoneState } from "../src/lib/assistantPhoneClient.ts";
import { phoneSyncStore, retryPhoneSync } from "../src/lib/phoneSyncState.ts";
import { startRelayLink, stopRelayLink } from "../src/lib/relay.ts";
import { settingsStore } from "../src/lib/store.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

function calmGuards(patch: Partial<AssistantPhoneWakeGuards> = {}): AssistantPhoneWakeGuards {
  return {
    bodyWidth: 1280,
    hasOpenModal: false,
    isComposingMain: false,
    isComposingPhone: false,
    isImeActive: false,
    isOwnerEditingApproval: false,
    isOwnerInTakeover: false,
    isOwnerViewingOtherThread: false,
    isOwnerViewingOtherAssistant: false,
    wouldShiftMainComposer: false,
    ...patch,
  };
}

function makeActivity(
  overrides: Partial<AssistantPhoneLiveActivity> & Pick<AssistantPhoneLiveActivity, "opId" | "seq" | "assistantId" | "stage">,
): AssistantPhoneLiveActivity {
  return {
    turnId: overrides.opId,
    channel: "feishu",
    statusText: "",
    updatedAt: Date.now(),
    ...overrides,
  };
}

test("multi-assistant terminal traces are retained per assistant across background turns, switches, and receipt-hold expiry", (t) => {
  t.after(() => resetAssistantPhoneSession());
  resetAssistantPhoneSession();
  const baseTs = Date.now();
  assistantPhoneStore.set({
    open: true,
    presenceMode: "pinned",
    activeAssistantId: "main",
    assistants: [
      { id: "main", name: "小羊", roleLabel: "主助理", connectedChannels: ["feishu"] },
      { id: "proj-alpha", name: "研发伙伴", roleLabel: "协作伙伴", connectedChannels: ["qq"] },
    ],
  });

  // Background partner finishes both a failed turn and a sent turn while `main` is active.
  assert.equal(
    applySocialPhoneLiveEvent(
      makeActivity({
        opId: "op-alpha-fail",
        seq: 1,
        assistantId: "proj-alpha",
        threadId: "th-alpha-1",
        channel: "qq",
        stage: "reading",
        updatedAt: baseTs + 10,
      }),
      calmGuards({ isOwnerViewingOtherAssistant: true }),
    ),
    true,
  );
  assert.equal(
    applySocialPhoneLiveEvent(
      makeActivity({
        opId: "op-alpha-fail",
        seq: 2,
        assistantId: "proj-alpha",
        threadId: "th-alpha-1",
        channel: "qq",
        stage: "failed",
        updatedAt: baseTs + 20,
      }),
      calmGuards({ isOwnerViewingOtherAssistant: true }),
    ),
    true,
  );
  assert.equal(
    applySocialPhoneLiveEvent(
      makeActivity({
        opId: "op-alpha-sent",
        seq: 1,
        assistantId: "proj-alpha",
        threadId: "th-alpha-2",
        channel: "qq",
        stage: "sending",
        updatedAt: baseTs + 30,
      }),
      calmGuards({ isOwnerViewingOtherAssistant: true }),
    ),
    true,
  );
  assert.equal(
    applySocialPhoneLiveEvent(
      makeActivity({
        opId: "op-alpha-sent",
        seq: 2,
        assistantId: "proj-alpha",
        threadId: "th-alpha-2",
        channel: "qq",
        stage: "sent",
        updatedAt: baseTs + 40,
      }),
      calmGuards({ isOwnerViewingOtherAssistant: true }),
    ),
    true,
  );

  // Active `main` assistant has two parallel turns: op-main-a keeps running while op-main-b terminates as unverified.
  applySocialPhoneLiveEvent(
    makeActivity({
      opId: "op-main-a",
      seq: 1,
      assistantId: "main",
      threadId: "th-main-1",
      stage: "drafting",
      updatedAt: baseTs + 50,
    }),
    calmGuards(),
  );
  applySocialPhoneLiveEvent(
    makeActivity({
      opId: "op-main-b",
      seq: 1,
      assistantId: "main",
      threadId: "th-main-2",
      stage: "sending",
      updatedAt: baseTs + 60,
    }),
    calmGuards(),
  );
  applySocialPhoneLiveEvent(
    makeActivity({
      opId: "op-main-b",
      seq: 2,
      assistantId: "main",
      threadId: "th-main-2",
      stage: "unverified",
      updatedAt: baseTs + 70,
    }),
    calmGuards(),
  );

  const alphaTraces = getAssistantPhoneTraces(assistantPhoneStore.get(), "proj-alpha");
  assert.deepEqual(
    alphaTraces.map((tr) => [tr.opId, tr.stage]),
    [
      ["op-alpha-sent", "sent"],
      ["op-alpha-fail", "failed"],
    ],
  );

  const mainTraces = getAssistantPhoneTraces(assistantPhoneStore.get(), "main");
  assert.deepEqual(
    mainTraces.map((tr) => [tr.opId, tr.stage]),
    [
      ["op-main-a", "drafting"],
      ["op-main-b", "unverified"],
    ],
  );

  // Switching assistants back and forth preserves both assistants' terminal traces.
  selectAssistantPhoneIdentity("proj-alpha");
  assert.deepEqual(
    getAssistantPhoneTraces(assistantPhoneStore.get(), "proj-alpha").map((tr) => tr.opId),
    ["op-alpha-sent", "op-alpha-fail"],
  );
  selectAssistantPhoneIdentity("main");

  // Even after op-main-a finishes and the 3s receipt-hold banner clears liveActivity, terminal traces remain retained.
  applySocialPhoneLiveEvent(
    makeActivity({
      opId: "op-main-a",
      seq: 2,
      assistantId: "main",
      threadId: "th-main-1",
      stage: "sent",
      updatedAt: baseTs + 80,
    }),
    calmGuards(),
  );
  completeAssistantPhoneReceiptHold();
  assert.equal(assistantPhoneStore.get().liveActivity, null);
  assert.deepEqual(
    getAssistantPhoneTraces(assistantPhoneStore.get(), "main").map((tr) => [tr.opId, tr.stage]),
    [
      ["op-main-a", "sent"],
      ["op-main-b", "unverified"],
    ],
  );

  resetAssistantPhoneSession();
  assert.deepEqual(getAssistantPhoneTraces(assistantPhoneStore.get(), "main"), []);
  assert.deepEqual(getAssistantPhoneTraces(assistantPhoneStore.get(), "proj-alpha"), []);
});

test("phone input guard blocks wake/collapse and background loadSocialPhoneState uses stale-while-revalidate", async (t) => {
  const originalSocket = globalThis.WebSocket;
  const savedSettings = settingsStore.get();
  const server = "https://pocket.example.com";
  const deviceId = randomUUID();

  class FakeSocket {
    static OPEN = 1;
    readyState = 0;
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;

  let deferred = Promise.withResolvers<Response>();
  let fetchStarted = Promise.withResolvers<void>();
  let fetchCount = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (!url.endsWith("/social-phone/state")) return Response.json({});
    fetchCount += 1;
    fetchStarted.resolve();
    return deferred.promise;
  });

  t.after(() => {
    stopRelayLink();
    clearSocialPhoneUnsupported();
    globalThis.WebSocket = originalSocket;
    settingsStore.set(savedSettings);
    resetAssistantPhoneSession();
  });

  // 1) Typing inside the phone blocks auto-expand and receipt-hold auto-collapse.
  assert.equal(
    shouldAutoExpandPhoneForActivity(
      { presenceMode: "collapsed", dismissedTurnIds: {} },
      makeActivity({ opId: "op-wake", seq: 1, assistantId: "main", stage: "reading" }),
      calmGuards({ isComposingPhone: true }),
    ),
    false,
  );
  assistantPhoneStore.set({
    open: true,
    presenceMode: "receipt_hold",
    activeThreadId: "th-open",
    hoverPaused: false,
    liveActivity: makeActivity({ opId: "op-hold", seq: 2, assistantId: "main", stage: "sent" }),
  });
  completeAssistantPhoneReceiptHold({ phoneInputActive: true });
  assert.equal(assistantPhoneStore.get().open, true);
  assert.equal(assistantPhoneStore.get().presenceMode, "receipt_hold");
  assert.equal(assistantPhoneStore.get().activeThreadId, "th-open");

  // 2) Background refresh when already `ready` keeps `phase === "ready"` in-flight and hydrates terminal traces.
  resetAssistantPhoneSession();
  settingsStore.set({ server, deviceId, notifications: false });
  startRelayLink(server, randomUUID());
  phoneSyncStore.set({ phase: "ready", reason: "" });

  const bgPromise = loadSocialPhoneState();
  assert.equal(fetchCount, 1);
  assert.equal(phoneSyncStore.get().phase, "ready", "background refresh must not drop ready -> loading");

  const snapTs = Date.now();
  deferred.resolve(
    Response.json({
      ok: true,
      version: SOCIAL_PHONE_PROTOCOL_VERSION,
      assistants: [
        { id: "main", name: "小羊", kind: "main", connectedChannels: ["feishu"] },
        { id: "proj-alpha", name: "研发伙伴", kind: "project", connectedChannels: ["qq"] },
      ],
      accounts: [],
      threads: [],
      approvals: [],
      recentActivity: [
        {
          opId: "op-srv-fail",
          seq: 2,
          assistantId: "proj-alpha",
          channel: "qq",
          threadId: "th-alpha-srv",
          targetLabel: "研发群",
          phase: "failed",
          ts: snapTs,
        },
      ],
      onlineChannelCount: 1,
      generatedAt: snapTs,
    }),
  );
  assert.equal(await bgPromise, true);
  assert.equal(phoneSyncStore.get().phase, "ready");
  assert.deepEqual(
    getAssistantPhoneTraces(assistantPhoneStore.get(), "proj-alpha").map((tr) => [tr.opId, tr.stage]),
    [["op-srv-fail", "failed"]],
  );

  // 3) Explicit manual retry still transitions to `loading` while in-flight.
  deferred = Promise.withResolvers<Response>();
  fetchStarted = Promise.withResolvers<void>();
  const manualPromise = retryPhoneSync();
  await fetchStarted.promise;
  assert.equal(phoneSyncStore.get().phase, "loading");
  deferred.resolve(
    Response.json({
      ok: true,
      version: SOCIAL_PHONE_PROTOCOL_VERSION,
      assistants: [{ id: "main", name: "小羊", kind: "main", connectedChannels: [] }],
      accounts: [],
      threads: [],
      approvals: [],
      recentActivity: [],
      onlineChannelCount: 0,
      generatedAt: Date.now(),
    }),
  );
  assert.equal(await manualPromise, true);
  assert.equal(phoneSyncStore.get().phase, "ready");
});

const probeEntry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { SOCIAL_PHONE_PROTOCOL_VERSION } from "@herdr-pocket/protocol";
import { AssistantPhoneSurface } from "/src/components/AssistantPhoneSurface.tsx";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { assistantPhoneStore as phone, computeAssistantPhoneLayout } from "/src/lib/assistantPhoneState.ts";
import { dispatchSocialPhoneWsFrame } from "/src/lib/assistantPhoneClient.ts";
import { phoneSyncStore as sync } from "/src/lib/phoneSyncState.ts";
import { settingsStore as settings } from "/src/lib/store.ts";
import { assistantStore } from "/src/lib/assistant.ts";
import { startRelayLink } from "/src/lib/relay.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-phone.css";
import "/src/styles/radio-pages.css";

const server = "https://pocket.example.com";
const mainBinding = crypto.randomUUID();
const alphaBinding = crypto.randomUUID();
const mainConn = crypto.randomUUID();
const alphaConn = crypto.randomUUID();
const mainGen = crypto.randomUUID();
const alphaGen = crypto.randomUUID();
const now = Date.now();

const mainThread = {
  id: "th-main-1",
  assistantId: "main",
  bindingId: mainBinding,
  connectorId: mainConn,
  roomId: "room-main",
  channel: "feishu",
  channelLabel: "飞书",
  title: "产品需求群",
  chatType: "group",
  avatarInitial: "产",
  timeLabel: "10:00",
  lastMessageAt: now - 5000,
  senderSummary: "林岚",
  snippet: "麻烦确认一下今天排期",
  unreadCount: 0,
  status: "unreplied",
  takenOver: false,
  messages: [
    { id: "m-1", senderKind: "external", senderName: "林岚", text: "麻烦确认一下今天排期", timeLabel: "10:00" },
  ],
};

const alphaThread = {
  id: "th-alpha-1",
  assistantId: "proj-alpha",
  bindingId: alphaBinding,
  connectorId: alphaConn,
  roomId: "room-alpha",
  channel: "qq",
  channelLabel: "QQ",
  title: "发布值守群",
  chatType: "group",
  avatarInitial: "发",
  timeLabel: "10:01",
  lastMessageAt: now - 4000,
  senderSummary: "值班",
  snippet: "构建回执异常请看下",
  unreadCount: 1,
  status: "unreplied",
  takenOver: false,
  messages: [
    { id: "a-1", senderKind: "external", senderName: "值班", text: "构建回执异常请看下", timeLabel: "10:01" },
  ],
};

let stateFetchPending = null;
let stateFetchCount = 0;
window.WebSocket = class { static OPEN = 1; close() {} };
window.fetch = async (url) => {
  if (String(url).endsWith("/social-phone/state")) {
    stateFetchCount += 1;
    if (stateFetchPending) await stateFetchPending.promise;
    const t = Date.now();
    return Response.json({
      ok: true,
      version: SOCIAL_PHONE_PROTOCOL_VERSION,
      assistants: [
        { id: "main", name: "小羊", kind: "main", roleLabel: "主助理", generationUid: mainGen, connectedChannels: ["feishu"] },
        { id: "proj-alpha", name: "研发伙伴", kind: "project", roleLabel: "协作伙伴", generationUid: alphaGen, connectedChannels: ["qq"] },
      ],
      accounts: [
        { id: "acc-main", bindingId: mainBinding, connectorId: mainConn, assistantId: "main", channel: "feishu", channelLabel: "飞书", botName: "飞书主号", enabled: true, liveState: "connected" },
        { id: "acc-alpha", bindingId: alphaBinding, connectorId: alphaConn, assistantId: "proj-alpha", channel: "qq", channelLabel: "QQ", botName: "研发值守号", enabled: true, liveState: "connected" },
      ],
      threads: [
        {
          id: "th-main-1", assistantId: "main", bindingId: mainBinding, connectorId: mainConn, roomId: "room-main",
          channel: "feishu", channelLabel: "飞书", title: "产品需求群", chatType: "group", avatarInitial: "产",
          senderSummary: "林岚", snippet: "我补了一条新备注", unreadCount: 0, status: "unreplied", takenOver: false,
          lastMessageAt: t, updatedAt: t,
          messages: [
            { id: "m-1", senderKind: "external", senderName: "林岚", text: "麻烦确认一下今天排期", createdAt: now - 5000 },
            { id: "m-2", senderKind: "external", senderName: "林岚", text: "我补了一条新备注", createdAt: t },
          ],
        },
        {
          id: "th-alpha-1", assistantId: "proj-alpha", bindingId: alphaBinding, connectorId: alphaConn, roomId: "room-alpha",
          channel: "qq", channelLabel: "QQ", title: "发布值守群", chatType: "group", avatarInitial: "发",
          senderSummary: "值班", snippet: "构建回执异常请看下", unreadCount: 1, status: "unreplied", takenOver: false,
          lastMessageAt: now - 4000, updatedAt: now - 4000,
          messages: [
            { id: "a-1", senderKind: "external", senderName: "值班", text: "构建回执异常请看下", createdAt: now - 4000 },
          ],
        },
      ],
      approvals: [],
      recentActivity: [
        { opId: "op-alpha-ok", seq: 2, assistantId: "proj-alpha", channel: "qq", threadId: "th-alpha-1", targetLabel: "发布值守群", phase: "sent", ts: t - 500 },
        { opId: "op-alpha-err", seq: 2, assistantId: "proj-alpha", channel: "qq", threadId: "th-alpha-1", targetLabel: "发布值守群", phase: "failed", ts: t },
      ],
      onlineChannelCount: 2,
      generatedAt: t,
    });
  }
  return Response.json({ ok: true });
};

settings.set({ server, deviceId: crypto.randomUUID(), notifications: false });
assistantStore.set({ items: [], settings: { ...assistantStore.get().settings, teaHouseEnabled: false } });
startRelayLink(server, crypto.randomUUID());
sync.set({ phase: "ready", reason: "" });
phone.set({
  open: true,
  presenceMode: "pinned",
  serverBacked: true,
  activeAssistantId: "main",
  activeThreadId: "th-main-1",
  assistants: [
    { id: "main", name: "小羊", roleLabel: "主助理", generationUid: mainGen, connectedChannels: ["feishu"] },
    { id: "proj-alpha", name: "研发伙伴", roleLabel: "协作伙伴", generationUid: alphaGen, connectedChannels: ["qq"] },
  ],
  accounts: [
    { id: "acc-main", bindingId: mainBinding, connectorId: mainConn, assistantId: "main", channel: "feishu", channelLabel: "飞书", displayName: "飞书主号", enabled: true, liveState: "connected" },
    { id: "acc-alpha", bindingId: alphaBinding, connectorId: alphaConn, assistantId: "proj-alpha", channel: "qq", channelLabel: "QQ", displayName: "研发值守号", enabled: true, liveState: "connected" },
  ],
  threads: [mainThread, alphaThread],
});

const root = createRoot(document.getElementById("test"));
flushSync(() =>
  root.render(h(ToastProvider, null, h(AssistantPhoneSurface, { layout: computeAssistantPhoneLayout(1280, 0, true) }))),
);

let originalInput = null;
window.run = async () => {
  // Wait for any initial mount fetch to settle before starting the interaction scenario.
  await new Promise((r) => setTimeout(r, 30));
  const input = document.querySelector('[data-testid="assistant-phone-reply-input"]');
  if (!input) throw new Error("missing initial reply input");
  originalInput = input;
  input.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "正在输入回复草稿");
  flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
  input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "正" }));

  // Arm deferred background refresh and inject a background partner failure WS frame.
  stateFetchPending = Promise.withResolvers();
  const beforeFetches = stateFetchCount;
  dispatchSocialPhoneWsFrame({
    type: "social_phone_event",
    event: {
      opId: "op-alpha-err",
      seq: 2,
      assistantId: "proj-alpha",
      channel: "qq",
      threadId: "th-alpha-1",
      targetLabel: "发布值守群",
      phase: "failed",
      ts: Date.now(),
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  const duringInput = document.querySelector('[data-testid="assistant-phone-reply-input"]');
  const during = {
    fetchStarted: stateFetchCount > beforeFetches,
    phase: sync.get().phase,
    sameNode: duringInput === originalInput,
    stillFocused: document.activeElement === originalInput,
    draft: duringInput?.value ?? "",
    readonlyPresent: !!document.querySelector('[data-testid="assistant-phone-reply-readonly"]'),
  };

  // Resolve the background refresh while user is still typing/composing.
  stateFetchPending.resolve();
  await new Promise((r) => setTimeout(r, 40));

  const afterInput = document.querySelector('[data-testid="assistant-phone-reply-input"]');
  const after = {
    phase: sync.get().phase,
    sameNode: afterInput === originalInput,
    stillFocused: document.activeElement === originalInput,
    draft: afterInput?.value ?? "",
    readonlyPresent: !!document.querySelector('[data-testid="assistant-phone-reply-readonly"]'),
    messageCount: document.querySelectorAll(".ap-messages .ap-bubble").length,
  };

  // End composition, go back to list, switch inside the single phone to proj-alpha, and inspect retained traces.
  afterInput.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "正" }));
  flushSync(() => document.querySelector('[data-testid="assistant-phone-back-btn"]').click());
  flushSync(() => document.querySelector('[data-testid="phone-switch-trigger"]').click());
  flushSync(() => document.querySelector('[data-testid="phone-switch-to-proj-alpha"]').click());

  const strip = document.querySelector('[data-testid="assistant-phone-trace-strip"]');
  const errTrace = document.querySelector('[data-testid="assistant-phone-trace-op-alpha-err"]');
  const okTrace = document.querySelector('[data-testid="assistant-phone-trace-op-alpha-ok"]');
  const traceSnapshot = {
    stripVisible: !!strip,
    errStage: errTrace?.getAttribute("data-stage") ?? null,
    errTone: errTrace?.getAttribute("data-tone") ?? null,
    okStage: okTrace?.getAttribute("data-stage") ?? null,
  };

  // Clicking the retained failed trace jumps directly into proj-alpha's thread inside the phone.
  flushSync(() => errTrace.click());
  const openedThreadTitle = document.querySelector(".ap-thread-name")?.textContent ?? null;
  const activeAssistantAfter = phone.get().activeAssistantId;

  return { during, after, traceSnapshot, openedThreadTitle, activeAssistantAfter };
};
`;

test("live desktop phone preserves focused DOM input & IME draft during background refresh and renders retained multi-assistant traces", async (t) => {
  await runRendererProbe(t, { entry: probeEntry, entries: ["src/components/AssistantPhoneSurface.tsx"] }, async (page) => {
    const res = await page.evalJson("window.run()");
    assert.deepEqual(res.during, {
      fetchStarted: true,
      phase: "ready",
      sameNode: true,
      stillFocused: true,
      draft: "正在输入回复草稿",
      readonlyPresent: false,
    });
    assert.deepEqual(res.after, {
      phase: "ready",
      sameNode: true,
      stillFocused: true,
      draft: "正在输入回复草稿",
      readonlyPresent: false,
      messageCount: 2,
    });
    // RadioPhoneInbox intentionally surfaces only outstanding exceptions (failed/unverified)
    // in the trace strip; successful deliveries remain in the activity timeline.
    assert.deepEqual(res.traceSnapshot, {
      stripVisible: true,
      errStage: "failed",
      errTone: "warn",
      okStage: null,
    });
    assert.equal(res.openedThreadTitle, "发布值守群");
    assert.equal(res.activeAssistantAfter, "proj-alpha");
  });
});
