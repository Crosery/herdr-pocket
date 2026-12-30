import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ASSISTANT_INITIAL_SYNC_LIMIT, type AssistantItem } from "@herdr-pocket/protocol";
import {
  ackAssistantIncident,
  applyAssistantState,
  assistantStore,
  getAssistantWatchRefCount,
  resetAssistantThreadFences,
  setAssistantWatching,
  upsertAssistantItem,
} from "../src/lib/assistant.ts";
import { settingsStore } from "../src/lib/store.ts";

const makeNotice = (id = "item-n1", patch: Partial<AssistantItem> = {}, noticePatch: Record<string, unknown> = {}): AssistantItem => ({
  id,
  ts: Date.parse("2026-12-30T04:00:00Z"),
  role: "notice",
  text: "需要确认摘要",
  triageTier: 2,
  incidentKey: "case-q16",
  ...patch,
  notice: {
    id,
    ts: Date.parse("2026-12-30T04:00:00Z"),
    kind: "blocked",
    verdict: "decide",
    title: "待确认",
    body: "需要确认摘要",
    urgent: true,
    triageTier: 2,
    incidentKey: "case-q16",
    ...noticePatch,
  },
});

test("Desktop Q16: reconnect snapshot missed badge, late local ack failure preserves remote ack, and stale replay preserves ack", async () => {
  const origFetch = globalThis.fetch;
  try {
    while (getAssistantWatchRefCount() > 0) setAssistantWatching(false);
    settingsStore.set({ server: "https://pocket.example.com", deviceId: "paired-a" });
    resetAssistantThreadFences("server-switch");

    const p0: AssistantItem = { id: "body-0", ts: Date.parse("2026-12-30T04:00:01Z"), role: "assistant", text: "校对记录" };
    const n1 = makeNotice();

    // 1. Offline missed notice arriving via reconnect GET snapshot increments badge just like live WS
    applyAssistantState({ items: [p0], busy: false, ready: true, voice: false, reminders: [] });
    assert.equal(assistantStore.get().unread, 0);
    applyAssistantState({ items: [p0, n1], busy: false, ready: true, voice: false, reminders: [] });
    assert.equal(assistantStore.get().unread, 1);
    upsertAssistantItem(n1);
    assert.equal(assistantStore.get().unread, 1);

    // 2. Late local ack failure MUST NOT roll back a cross-device remote ack received while HTTP was in flight
    let rejectAck!: (e: Error) => void;
    globalThis.fetch = (() => new Promise<Response>((_res, rej) => { rejectAck = rej; })) as typeof fetch;
    const ackP = ackAssistantIncident("case-q16", "app");
    assert.equal(assistantStore.get().unread, 0);
    const remoteAck = makeNotice("item-n1", { acknowledged: true, acknowledgedAt: Date.now() + 5, acknowledgedBy: "Other client" }, { acknowledged: true, acknowledgedAt: Date.now() + 5, acknowledgedBy: "Other client" });
    upsertAssistantItem(remoteAck);
    rejectAck(new Error("synthetic offline"));
    const res = await ackP;
    assert.equal(res.ok, false);
    const itemAfter = assistantStore.get().items.find((x) => x.id === "item-n1");
    assert.equal(itemAfter?.acknowledged, true, "remote ack MUST survive late local ack failure");
    assert.equal(assistantStore.get().unread, 0);

    // 3. Stale unacked replay after remote ack preserves acknowledged flag and keeps unread=0
    upsertAssistantItem(n1);
    assert.equal(assistantStore.get().items.find((x) => x.id === "item-n1")?.acknowledged, true);
    assert.equal(assistantStore.get().unread, 0);

    // 4. Paired out-of-window notice (len=121) clears when in-window sibling ordinary item receives ack; in-window 2-item keeps item-level ack
    resetAssistantThreadFences("reset-clear");
    const nA = makeNotice("item-a1");
    const nB = makeNotice("item-a2");
    upsertAssistantItem(nA);
    upsertAssistantItem(nB);
    assert.equal(assistantStore.get().unread, 2);
    upsertAssistantItem(makeNotice("item-a1", { acknowledged: true, acknowledgedAt: nA.ts + 1 }, { acknowledged: true, acknowledgedAt: nA.ts + 1 }));
    assert.equal(assistantStore.get().unread, 1, "in-window single-item ack must not clear second in-window notice");

    resetAssistantThreadFences("reset-clear");
    const baseTs = Date.parse("2026-12-30T04:00:00Z");
    upsertAssistantItem(makeNotice("item-old", { ts: baseTs }, { ts: baseTs }));
    for (let i = 0; i < ASSISTANT_INITIAL_SYNC_LIMIT - 1; i += 1) {
      upsertAssistantItem({ id: `fill-${i}`, ts: baseTs + i + 1, role: "assistant", text: "进度" });
    }
    const tailSibling: AssistantItem = { id: "tail-sib", ts: baseTs + 200, role: "assistant", text: "校对", incidentKey: "case-q16" };
    upsertAssistantItem(tailSibling);
    assert.equal(assistantStore.get().unread, 1);
    upsertAssistantItem({ ...tailSibling, acknowledged: true, acknowledgedAt: baseTs + 201, acknowledgedBy: "合成确认" });
    assert.equal(assistantStore.get().items.find((x) => x.id === "item-old")?.acknowledged, true);
    assert.equal(assistantStore.get().unread, 0);

    // 5. Q16 visibility contract: parked (direct / tasks / teahouse) and empty main chat never acquire assistant watch
    const viewSrc = readFileSync(new URL("../src/views/AssistantView.tsx", import.meta.url), "utf8");
    const shellSrc = readFileSync(new URL("../src/mobile/MobileAppShell.tsx", import.meta.url), "utf8");
    assert.match(viewSrc, /const canWatchMain = loaded && items\.length > 0;/);
    assert.match(viewSrc, /direct \|\| parked \|\| \(typeof canWatchMain === "boolean" && !canWatchMain\)/);
    assert.match(shellSrc, /parked=\{mobileTasksOpen \|\| \(teaHouseEnabled && mobileAssistantSub === "teahouse"\)\}/);
  } finally {
    globalThis.fetch = origFetch;
  }
});
