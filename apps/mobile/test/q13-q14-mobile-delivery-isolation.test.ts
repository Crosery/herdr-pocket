import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, Device } from "@herdr-pocket/protocol";

const moduleName = "node:module";
const { registerHooks } = await import(moduleName);
const protocolUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const storageMap = new Map<string, string>();
const rpcLog: Array<{ deviceId: string; method: string; params: Record<string, unknown> }> = [];
let rpcHandler: (deviceId: string, method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>> =
  async (deviceId) => ({ ok: true, deviceId, position: 0, waiting: false });

(globalThis as Record<string, unknown>).__q13MobileTest = {
  storageMap,
  rpcLog,
  call: (deviceId: string, method: string, params: Record<string, unknown>) => {
    rpcLog.push({ deviceId, method, params });
    return rpcHandler(deviceId, method, params);
  },
};

const mocks: Record<string, string> = {
  "react-native": "export const AppState={addEventListener(){return {remove(){}}}}; export const Platform={OS:'ios'};",
  "@react-native-async-storage/async-storage": `
    const m = globalThis.__q13MobileTest.storageMap;
    const api = {
      async getItem(k) { return m.has(k) ? m.get(k) : null; },
      async setItem(k, v) { m.set(k, String(v)); },
      async removeItem(k) { m.delete(k); },
    };
    export default api;
    export const getItem = api.getItem, setItem = api.setItem, removeItem = api.removeItem;
  `,
  "expo-file-system": "export const EncodingType={Base64:'base64'}; export const readAsStringAsync=async()=>''; export const getInfoAsync=async()=>({exists:false}); export const deleteAsync=async()=>{};",
  "expo-file-system/legacy": "export const EncodingType={Base64:'base64'}; export const readAsStringAsync=async()=>''; export const getInfoAsync=async()=>({exists:false}); export const deleteAsync=async()=>{};",
  "expo-image-picker": "export default {};",
  "expo-document-picker": "export default {};",
  "expo-image-manipulator": "export default {};",
  "expo-secure-store": "export const getItemAsync=async()=>{throw new Error('unused')}; export const setItemAsync=async()=>{throw new Error('unused')}; export const deleteItemAsync=async()=>{throw new Error('unused')};",
  "../../modules/pocket-native": "export const PocketNative = null;",
  "./relay": `
    export class RelayError extends Error { constructor(code, message, uncertain = false) { super(message); this.code = code; this.uncertain = uncertain; } }
    export const call = (...args) => globalThis.__q13MobileTest.call(...args);
    export const ensureDirectLinkNow = async () => null;
    export const getDirectEndpoint = () => null;
    export const getDirectClient = () => null;
    export const getDirectLink = () => null;
  `,
  "./mobileSessionEventsCache": "export const getMobileSessionEvents = () => null; export const clearAllMobileSessionEvents = () => {};",
};

type ResolveCtx = { parentURL?: string };
const hooks = registerHooks({
  resolve(id: string, ctx: ResolveCtx, next: (spec: string, c: ResolveCtx) => { url: string }) {
    if (id === "@herdr-pocket/protocol") return next(protocolUrl, ctx);
    if (mocks[id]) return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(mocks[id]) };
    if ((id.startsWith("./") || id.startsWith("../")) && ctx.parentURL?.includes("/apps/mobile/src/") && !/\.[a-z]+$/i.test(id)) {
      return next(`${id}.ts`, ctx);
    }
    return next(id, ctx);
  },
});

const storeMod = await import("../src/lib/store.ts");
const draftsMod = await import("../src/lib/drafts.ts");
const outboxMod = await import("../src/lib/outbox.ts");
const queueMod = await import("../src/lib/chatQueue.ts");
const guardMod = await import("../src/lib/mobileDeliveryGuard.ts");
hooks.deregister();

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeDevice(id: string, name: string, online = true): Device {
  return { id, name, kind: "host", online, createdAt: 0, lastSeenAt: 0 };
}

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  return {
    localId: "hc:1",
    source: "hc",
    harness: "claude",
    cwd: "/workspace/demo",
    status: "working",
    ...overrides,
  } as Agent;
}

test("C3: early queue failure from host-a never contaminates host-b even with identical queueId", async () => {
  guardMod.runMobileDeliverySignOutCleanups();
  rpcLog.length = 0;
  const agentA = makeAgent({ key: "host-a/hc:1", deviceId: "host-a", sessionKey: "sess-a1", programPid: 101 });
  const agentB = makeAgent({ key: "host-b/hc:1", deviceId: "host-b", sessionKey: "sess-b1", programPid: 201 });
  storeMod.useLive.setState({
    link: "online",
    devices: { "host-a": makeDevice("host-a", "A"), "host-b": makeDevice("host-b", "B") },
    agents: { "host-a": [agentA], "host-b": [agentB] },
  });

  const defA = deferred<Record<string, unknown>>();
  const defB = deferred<Record<string, unknown>>();
  rpcHandler = (deviceId) => (deviceId === "host-a" ? defA.promise : defB.promise);

  const pA = outboxMod.sendOut(agentA, "仅供演示，请概括标题。");
  const pB = outboxMod.sendOut(agentB, "仅供演示，请整理摘要。");

  outboxMod.onQueueEvent("host-a/hc:1", {
    queueId: "q-shared-1",
    deviceId: "host-a",
    agentKey: "host-a/hc:1",
    sessionKey: "sess-a1",
    status: "failed",
    message: "host-a 合成失败",
  });

  defB.resolve({ ok: true, deviceId: "host-b", queueId: "q-shared-1", sessionKey: "sess-b1", position: 0, waiting: false });
  await pB;
  defA.resolve({ ok: true, deviceId: "host-a", queueId: "q-shared-1", sessionKey: "sess-a1", position: 0, waiting: false });
  await pA;

  const pendingA = storeMod.usePending.getState().byAgent["host-a/hc:1"]?.[0];
  const pendingB = storeMod.usePending.getState().byAgent["host-b/hc:1"]?.[0];
  assert.equal(pendingA?.state, "failed");
  assert.equal(pendingA?.error, "host-a 合成失败");
  assert.equal(pendingB?.state, "sending");
  assert.equal(pendingB?.error, undefined);
});

test("C4 & C5: queued drain & resend pause/refuse when agent exited to shell or rotated session, and valid sends carry requireAgent + fence", async () => {
  guardMod.runMobileDeliverySignOutCleanups();
  rpcLog.length = 0;
  const busyA = makeAgent({ key: "host-a/hc:1", deviceId: "host-a", sessionKey: "sess-1", programPid: 101, isShell: false, exitedToShell: false });
  storeMod.useLive.setState({
    link: "online",
    devices: { "host-a": makeDevice("host-a", "A") },
    agents: { "host-a": [busyA] },
  });

  queueMod.enqueueMobilePrompt(busyA, "仅供演示，请概括标题。");
  storeMod.useLive.setState({
    agents: { "host-a": [{ ...busyA, status: "idle", exitedToShell: true, sessionKey: undefined, programPid: 999 }] },
  });
  queueMod.runDrainTick();
  const paused = queueMod.useMobileQueue.getState().byAgent["host-a/hc:1"]?.[0];
  assert.equal(paused?.text, "仅供演示，请概括标题。");
  assert.match(paused?.pausedReason ?? "", /命令行|Shell/);
  assert.equal(rpcLog.length, 0);

  guardMod.runMobileDeliverySignOutCleanups();
  rpcLog.length = 0;
  storeMod.useLive.setState({ agents: { "host-a": [busyA] } });
  rpcHandler = async () => { throw new Error("offline"); };
  await outboxMod.sendOut(busyA, "仅供演示，请整理摘要。");
  assert.equal(rpcLog[0]?.params.requireAgent, true);
  assert.equal(rpcLog[0]?.params.expectedSessionKey, "sess-1");
  assert.equal(rpcLog[0]?.params.expectedProgramPid, 101);

  const failedId = storeMod.usePending.getState().byAgent["host-a/hc:1"]?.[0]?.id!;
  storeMod.useLive.setState({
    agents: { "host-a": [{ ...busyA, status: "idle", sessionKey: "sess-2", programPid: 202 }] },
  });
  rpcLog.length = 0;
  const resendRes = await outboxMod.resend("host-a/hc:1", failedId);
  assert.equal(resendRes.ok, false);
  assert.equal(rpcLog.length, 0);
  assert.equal(storeMod.usePending.getState().byAgent["host-a/hc:1"]?.[0]?.text, "仅供演示，请整理摘要。");

  // Legacy persisted queue item (missing target) pauses on sanitize and never auto-drains
  guardMod.runMobileDeliverySignOutCleanups();
  rpcLog.length = 0;
  const legacySanitized = queueMod.sanitizeMobileQueueByAgent({
    "host-a/hc:1": [{ id: "mq-legacy-1", agentKey: "host-a/hc:1", deviceId: "host-a", text: "仅供演示，请概括标题。", pictures: [], createdAt: Date.now() }],
  });
  assert.match(legacySanitized["host-a/hc:1"]?.[0]?.pausedReason ?? "", /缺少可验证的原会话标识/);
  queueMod.useMobileQueue.setState({ byAgent: legacySanitized });
  storeMod.useLive.setState({ agents: { "host-a": [{ ...busyA, status: "idle" }] } });
  queueMod.runDrainTick();
  assert.equal(rpcLog.length, 0);
  assert.equal(queueMod.useMobileQueue.getState().byAgent["host-a/hc:1"]?.[0]?.text, "仅供演示，请概括标题。");

  // Transient reconnect missing identity -> waits without permanent pause, then resumes once when identity returns
  guardMod.runMobileDeliverySignOutCleanups();
  rpcLog.length = 0;
  rpcHandler = async (deviceId) => ({ ok: true, deviceId, position: 0, waiting: false });
  storeMod.useLive.setState({ agents: { "host-a": [busyA] } });
  queueMod.enqueueMobilePrompt(busyA, "仅供演示，请概括标题。");
  storeMod.useLive.setState({ agents: { "host-a": [{ ...busyA, status: "idle", sessionKey: undefined, programPid: undefined }] } });
  queueMod.runDrainTick();
  assert.equal(rpcLog.length, 0);
  const waitingMob = queueMod.useMobileQueue.getState().byAgent["host-a/hc:1"]?.[0];
  assert.equal(waitingMob?.text, "仅供演示，请概括标题。");
  assert.equal(waitingMob?.pausedReason, undefined);

  storeMod.useLive.setState({ agents: { "host-a": [{ ...busyA, status: "idle" }] } });
  queueMod.runDrainTick();
  queueMod.runDrainTick();
  await new Promise<void>((r) => setImmediate(r));
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(queueMod.useMobileQueue.getState().byAgent["host-a/hc:1"], undefined);
  assert.equal(rpcLog.filter((c) => c.method === "terminal.send").length, 1);
});

test("C6: mobile drafts persist attachments alongside text and signOut clears all delivery stores", async () => {
  storageMap.clear();
  await draftsMod.hydrateMobileDrafts();
  draftsMod.setMobileDraftText("host-a/hc:1", "仅供演示，请概括标题。");
  draftsMod.setMobileDraftPictures("host-a/hc:1", [
    { id: "p1", kind: "image", name: "demo.png", mime: "image/png", data: "AA==", width: 1, height: 1, bytes: 2 },
  ]);
  await draftsMod.flushMobileDraftsNow();
  assert.ok(storageMap.has("herdr-pocket-mobile-draft-attachments-v1"));

  guardMod.runMobileDeliverySignOutCleanups();
  assert.equal(draftsMod.getMobileDraft("host-a/hc:1").text, "");
  assert.equal(draftsMod.getMobileDraft("host-a/hc:1").pictures.length, 0);
  assert.deepEqual(queueMod.useMobileQueue.getState().byAgent, {});
  assert.deepEqual(storeMod.usePending.getState().byAgent, {});
});

test("Q24: mobile edit stashes unsent draft without auto-sending, and steer/interrupt refuse rotated/paused queued items", async () => {
  guardMod.runMobileDeliverySignOutCleanups();
  rpcLog.length = 0;
  const busyA = makeAgent({ key: "host-a/hc:1", deviceId: "host-a", sessionKey: "sess-1", programPid: 101 });
  storeMod.useLive.setState({
    link: "online",
    devices: { "host-a": makeDevice("host-a", "A") },
    agents: { "host-a": [busyA] },
  });

  // 1) Stash unsent draft B while editing queued A -> B never enters byAgent and never drains on idle.
  const qA = queueMod.enqueueMobilePrompt(busyA, "甲稿，稍后整理。");
  const popped = queueMod.popMobileQueuedPromptForEdit(busyA.key, qA.id);
  assert.equal(popped?.text, "甲稿，稍后整理。");
  queueMod.stashMobileUnsentDraftForEdit(busyA.key, "乙是未发草稿，请先留在本地。", [
    { id: "p-b", kind: "image", name: "agenda.png", mime: "image/png", data: "AA==", width: 1, height: 1, bytes: 2 },
  ]);
  storeMod.useLive.setState({ agents: { "host-a": [{ ...busyA, status: "idle" }] } });
  queueMod.runDrainTick();
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(rpcLog.length, 0);
  const restored = queueMod.popStashedMobileUnsentDraftForEdit(busyA.key);
  assert.equal(restored?.text, "乙是未发草稿，请先留在本地。");
  assert.equal(restored?.pictures.length, 1);

  // 2) Steer & interrupt on rotated session refuse BEFORE popping, keep item paused with original target, 0 RPCs.
  storeMod.useLive.setState({ agents: { "host-a": [busyA] } });
  const qSteer = queueMod.enqueueMobilePrompt(busyA, "甲稿，稍后整理。");
  const rotated = makeAgent({ key: "host-a/hc:1", deviceId: "host-a", status: "working", sessionKey: "sess-2", programPid: 202 });
  storeMod.useLive.setState({ agents: { "host-a": [rotated] } });
  const steerRes = await queueMod.steerMobileQueuedPromptNow(rotated, qSteer.id);
  assert.equal(steerRes.ok, false);
  const intRes = await queueMod.interruptAndSendMobileQueuedPrompt(rotated, qSteer.id);
  assert.equal(intRes.ok, false);
  assert.equal(rpcLog.length, 0);
  const kept = queueMod.useMobileQueue.getState().byAgent[busyA.key]?.[0];
  assert.equal(kept?.id, qSteer.id);
  assert.equal(kept?.target?.sessionKey, "sess-1");
  assert.match(kept?.pausedReason ?? "", /新会话/);
});

test("Q24b: mobile sequential queue edits preserve earlier unsent draft + pictures in FIFO ring and isolate sessions under same agentKey", () => {
  guardMod.clearAllStashedMobileUnsentDrafts();
  const key = "host-a/hc:1";
  const pic = { id: "p-b", kind: "image" as const, name: "agenda.png", mime: "image/png", data: "AA==", bytes: 2 };
  const doc = { id: "f-b", kind: "file" as const, name: "notes.txt", mime: "text/plain", data: "QQ==", bytes: 1 };

  assert.ok(guardMod.stashMobileUnsentDraftForEdit(key, "乙稿：整理标题", [pic, doc], "sess-1"));
  assert.ok(guardMod.stashMobileUnsentDraftForEdit(key, "甲稿：列出清单", [], "sess-1"));
  assert.equal(guardMod.getStashedMobileUnsentDrafts(key, "sess-1").length, 2);

  assert.equal(guardMod.getStashedMobileUnsentDrafts(key, "sess-2").length, 0);
  assert.equal(guardMod.getStashedMobileUnsentDrafts(key, "sess-1", true).length, 0);
  assert.equal(guardMod.popStashedMobileUnsentDraftForEdit(key, { expectedSessionKey: "sess-2" }), null);
  assert.equal(guardMod.popStashedMobileUnsentDraftForEdit(key, { exitedToShell: true }), null);

  const r1 = guardMod.popStashedMobileUnsentDraftForEdit<typeof pic | typeof doc>(key, { expectedSessionKey: "sess-1" });
  const r2 = guardMod.popStashedMobileUnsentDraftForEdit<typeof pic | typeof doc>(key, { expectedSessionKey: "sess-1" });
  assert.equal(r1?.text, "乙稿：整理标题");
  assert.equal(r1?.pictures.length, 2);
  assert.equal(r2?.text, "甲稿：列出清单");

  for (let i = 0; i < guardMod.MAX_STASHED_MOBILE_DRAFTS_PER_AGENT; i++) {
    assert.ok(guardMod.stashMobileUnsentDraftForEdit(key, `草稿 ${i}`, [], "sess-1"));
  }
  assert.equal(guardMod.canStashMobileUnsentDraftForEdit(key), false);
  assert.equal(guardMod.stashMobileUnsentDraftForEdit(key, "溢出草稿", [], "sess-1"), null);
  assert.equal(guardMod.getStashedMobileUnsentDrafts(key, "sess-1")[0]?.text, "草稿 0");
  guardMod.clearAllStashedMobileUnsentDrafts();
});
