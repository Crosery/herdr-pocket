import test from "node:test";
import assert from "node:assert/strict";
import type { AssistantItem } from "@herdr-pocket/protocol";
import type { Attachment } from "../src/lib/attach.ts";

interface ResolveHookResult { url: string; shortCircuit?: boolean; }
interface LoadHookResult { format: string; source: string; shortCircuit?: boolean; }
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: { parentURL?: string }) => ResolveHookResult) => ResolveHookResult;
    load: (url: string, context: Record<string, unknown>, nextLoad: (u: string, c: Record<string, unknown>) => LoadHookResult) => LoadHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileT083SendChainShims__";

async function ensureShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;
  const modSpec = "node:module";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
  const virtualModules = new Map<string, string>([
    ["@react-native-async-storage/async-storage", `export default { async getItem() { return null; }, async setItem() {}, async removeItem() {} };`],
    ["react-native", `export const Platform = { OS: "ios", Version: 18, constants: {} }; export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } }; export const InteractionManager = { runAfterInteractions(cb) { cb(); return { cancel() {} }; } }; export const Linking = { openURL: async () => true, canOpenURL: async () => true }; export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };`],
    ["expo-constants", `export default { expoConfig: { version: "0.3.46" }, nativeAppVersion: "0.3.46" };`],
    ["expo-secure-store", `export async function getItemAsync() { return "mobile-test-token"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`],
    ["expo-router", `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } }; export function useFocusEffect() {}`],
    ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t };`],
    ["zustand", `function createImpl(init){let s;const ls=new Set();const getState=()=>s;const setState=(p,r)=>{const n=typeof p==="function"?p(s):p;if(n===s)return;const prev=s;s=r?n:Object.assign({},s,n);for(const l of ls)l(s,prev);};const subscribe=l=>{ls.add(l);return()=>ls.delete(l);};const api={getState,setState,subscribe};s=init(setState,getState,api);const u=sel=>typeof sel==="function"?sel(s):s;Object.assign(u,api);return u;} export function create(init){return typeof init==="function"?createImpl(init):createImpl;}`],
    ["zustand/middleware", `export function createJSONStorage(g){return{getItem:async n=>{const r=await g().getItem(n);return r?JSON.parse(r):null;},setItem:async(n,v)=>{await g().setItem(n,JSON.stringify(v));},removeItem:async n=>{await g().removeItem(n);}};} export function persist(init){return(s,g,a)=>init(s,g,a);}`],
  ]);
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") return { url: protoUrl, shortCircuit: true };
      if (specifier.endsWith("modules/pocket-native")) return { url: "virtual-t083:pocket-native", shortCircuit: true };
      if (virtualModules.has(specifier)) return { url: `virtual-t083:${specifier}`, shortCircuit: true };
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z0-9]+$/i.test(specifier) && context.parentURL) {
        for (const ext of [".ts", ".tsx"]) {
          try { return nextResolve(`${specifier}${ext}`, context); } catch { /* try next */ }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "virtual-t083:pocket-native") return { format: "module", source: "export default {};", shortCircuit: true };
      if (url.startsWith("virtual-t083:")) {
        const src = virtualModules.get(url.slice("virtual-t083:".length));
        if (src !== undefined) return { format: "module", source: src, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

const RED_PIC: Attachment = {
  id: "pic-a", kind: "image", name: "red.png", mime: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP4z8DwHwAFAAH/VscvDQAAAABJRU5ErkJggg==",
  width: 1, height: 1, bytes: 70,
};
const BLUE_PIC: Attachment = {
  id: "pic-b", kind: "image", name: "blue.png", mime: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNgYPj/HwADAgH/OSkZvgAAAABJRU5ErkJggg==",
  width: 1, height: 1, bytes: 70,
};

test("Mobile Q01/Q02/Q03/Q04/Q06: atomic draft tx, pair-boundary isolation, length guard, exact clientMessageId, scoped stop, and rolling mixed-version safety", async () => {
  await ensureShims();
  const proto = await import("@herdr-pocket/protocol");
  const { useSettings } = await import("../src/lib/store.ts");
  const {
    applyAssistantState,
    getActiveAssistantMaxTextChars,
    onAssistantFrame,
    onAssistantSocketDisconnected,
    resetAssistantThreadFences,
    retryFailedAssistantSend,
    sendToAssistant,
    stopAssistantTurn,
    useAssistant,
    useAssistantDraft,
  } = await import("../src/lib/assistant.ts");

  const origFetch = globalThis.fetch;
  try {
    useSettings.setState({ server: "https://pocket.example.com", deviceId: "paired-a" });
    resetAssistantThreadFences("reset-clear");
    useAssistantDraft.getState().clearDraft();
    useAssistant.setState({ items: [], busy: false, busyLabel: null, ready: true, loaded: true, error: null });

    let fetchHits = 0;
    globalThis.fetch = (async () => { fetchHits += 1; throw new Error("should not call fetch"); }) as typeof fetch;
    assert.equal(getActiveAssistantMaxTextChars(), proto.LEGACY_ASSISTANT_MAX_TEXT_CHARS);
    await assert.rejects(() => sendToAssistant(`${"甲".repeat(proto.LEGACY_ASSISTANT_MAX_TEXT_CHARS - 1)}🧪请勿公开。`), /消息内容过长/);
    assert.equal(fetchHits, 0);
    applyAssistantState({ items: [], busy: false, ready: true, voice: false, reminders: [], sendCapabilities: proto.RELAY_ASSISTANT_SEND_CAPABILITIES });
    assert.equal(getActiveAssistantMaxTextChars(), proto.ASSISTANT_QUEUE_LIMITS.maxTextChars);
    await assert.rejects(() => sendToAssistant(`${"甲".repeat(proto.ASSISTANT_QUEUE_LIMITS.maxTextChars - 1)}🧪请勿公开。`), /消息内容过长/);
    assert.equal(fetchHits, 0);
    onAssistantSocketDisconnected();
    assert.equal(getActiveAssistantMaxTextChars(), proto.LEGACY_ASSISTANT_MAX_TEXT_CHARS);
    assert.equal(useSettings.getState().deviceId, "paired-a");

    // Atomic draft tx: never mix text A with image B or image A with text B
    useAssistantDraft.getState().setDraft("稿件甲");
    useAssistantDraft.getState().setPictures([RED_PIC]);
    const tx1 = useAssistantDraft.getState().beginSend("稿件甲", [RED_PIC]);
    useAssistantDraft.getState().setDraft("稿件乙");
    assert.equal(useAssistantDraft.getState().restoreFailedSend({ scopeKey: tx1.scopeKey, clearedEditSeq: tx1.clearedEditSeq, draft: "稿件甲", pictures: [RED_PIC], clientMessageId: tx1.clientMessageId }), "edited");
    assert.equal(useAssistantDraft.getState().draft, "稿件乙");
    assert.deepEqual(useAssistantDraft.getState().pictures, []);

    useAssistantDraft.getState().clearDraft();
    useAssistantDraft.getState().setDraft("稿件甲");
    useAssistantDraft.getState().setPictures([RED_PIC]);
    const tx2 = useAssistantDraft.getState().beginSend("稿件甲", [RED_PIC]);
    useAssistantDraft.getState().setPictures([BLUE_PIC]);
    assert.equal(useAssistantDraft.getState().restoreFailedSend({ scopeKey: tx2.scopeKey, clearedEditSeq: tx2.clearedEditSeq, draft: "稿件甲", pictures: [RED_PIC], clientMessageId: tx2.clientMessageId }), "edited");
    assert.equal(useAssistantDraft.getState().draft, "");
    assert.deepEqual(useAssistantDraft.getState().pictures.map((p) => p.name), ["blue.png"]);

    // Pair-boundary isolation
    useAssistantDraft.getState().clearDraft();
    useAssistantDraft.getState().setDraft("旧配对稿");
    useAssistantDraft.getState().setPictures([RED_PIC]);
    const txPair = useAssistantDraft.getState().beginSend("旧配对稿", [RED_PIC]);
    useSettings.setState({ deviceId: "paired-b" });
    assert.equal(useAssistantDraft.getState().restoreFailedSend({ scopeKey: txPair.scopeKey, clearedEditSeq: txPair.clearedEditSeq, draft: "旧配对稿", pictures: [RED_PIC], clientMessageId: txPair.clientMessageId }), "restored_dormant");
    assert.equal(useAssistantDraft.getState().draft, "");
    useSettings.setState({ deviceId: "paired-a" });
    assert.equal(useAssistantDraft.getState().draft, "旧配对稿");
    const txRetry = useAssistantDraft.getState().beginSend("旧配对稿", [RED_PIC]);
    assert.equal(txRetry.clientMessageId, txPair.clientMessageId);
    useAssistantDraft.getState().restoreFailedSend({ scopeKey: txRetry.scopeKey, clearedEditSeq: txRetry.clearedEditSeq, draft: "旧配对稿", pictures: [RED_PIC], clientMessageId: txRetry.clientMessageId });
    applyAssistantState({ items: [{ id: "u-confirmed-1", ts: Date.now(), role: "user", text: "旧配对稿", clientMessageId: txPair.clientMessageId }], busy: false, ready: true, voice: false, reminders: [], sendCapabilities: proto.RELAY_ASSISTANT_SEND_CAPABILITIES });
    assert.equal(useAssistantDraft.getState().draft, "");

    // Modern Relay: Q03 + retained failed retry + scoped stop
    const posts: Array<{ body: Record<string, unknown>; resolve: (r: Response) => void; reject: (e: Error) => void }> = [];
    const stops: Array<Record<string, unknown>> = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith("/v1/assistant/stop")) { stops.push(body); return Promise.resolve(new Response(JSON.stringify({ ok: true, stopped: true }), { status: 200 })); }
      return new Promise<Response>((resolve, reject) => { posts.push({ body, resolve, reject }); });
    }) as typeof fetch;

    const tick = () => new Promise<void>((r) => setImmediate(r));
    const pSend = sendToAssistant("请把图里的内容整理成三行", { images: [RED_PIC], onFailedDelivery: () => "retain" });
    await tick();
    const sentCid = String(posts[0]!.body.clientMessageId);
    const otherItem: AssistantItem = { id: "u-other-photo", ts: Date.now() + 5, role: "user", text: "请把图里的内容整理成三行", clientMessageId: "cid-other-device", attachments: [{ id: "att-2", kind: "image", name: "red.png", mime: "image/png", size: 70 }] };
    onAssistantFrame({ type: "assistant_item", item: otherItem });
    posts[0]!.reject(new Error("offline"));
    await assert.rejects(() => pSend, /offline|连不上/);
    const failed = useAssistant.getState().items.find((x) => x.id.startsWith(proto.FAILED_ASSISTANT_ITEM_PREFIX));
    assert.ok(failed && failed.error === true && failed.clientMessageId === sentCid);
    const pRetry = retryFailedAssistantSend(failed.id);
    await tick();
    assert.equal(posts[1]!.body.clientMessageId, sentCid);
    await stopAssistantTurn();
    assert.equal(stops.at(-1)?.targetClientMessageId, sentCid);
    posts[1]!.resolve(new Response(JSON.stringify({ item: { id: "u-retried", ts: Date.now() + 6, role: "user", text: "请把图里的内容整理成三行", clientMessageId: sentCid } }), { status: 200 }));
    await pRetry;

    // Rolling mixed-version (legacy Relay & WS reconnect during in-flight legacy stop + unnegotiated/legacy retry read-back)
    applyAssistantState({ items: [], busy: true, ready: true, voice: false, reminders: [] });
    let resolveStop!: (r: Response) => void;
    let legacyGets = 0, legacyPosts = 0;
    let legacyGetMode: "fail" | "delivered" = "fail";
    const legacyCids: string[] = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/assistant/stop")) return new Promise<Response>((resolve) => { resolveStop = resolve; });
      if (url.endsWith("/v1/assistant")) {
        legacyGets += 1;
        if (legacyGetMode === "fail") return Promise.reject(new Error("offline"));
        return Promise.resolve(new Response(JSON.stringify({
          items: [{ id: "u-mleg-1", ts: Date.now() + 20, role: "user", text: "请看这张图片。", attachments: [{ id: "a1", kind: "image", name: "样稿.gif", mime: "image/gif", size: 43 }] }],
          busy: false, ready: true, voice: false, reminders: [],
        }), { status: 200 }));
      }
      legacyPosts += 1;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      legacyCids.push(String(body.clientMessageId ?? ""));
      return Promise.reject(new Error("ack lost"));
    }) as typeof fetch;

    const mStopP = stopAssistantTurn();
    await tick();
    assert.equal(useAssistant.getState().busy, true);
    // WS drop + reconnect while independent HTTP stop is still in-flight MUST NOT lift the legacy stop barrier!
    onAssistantSocketDisconnected();
    await assert.rejects(() => sendToAssistant("乙稿禁止抢跑"), /旧版中继确认停止/);
    assert.equal(legacyPosts, 0);
    resolveStop(new Response(JSON.stringify({ ok: true, stopped: true }), { status: 200 }));
    await mStopP;
    assert.equal(useAssistant.getState().busy, false);

    // Unconfirmed legacy stop rejection MUST throw and keep busy truthful until server reports idle
    applyAssistantState({ items: [], busy: true, ready: true, voice: false, reminders: [] });
    const savedLegacyFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).endsWith("/v1/assistant/stop")) return Promise.reject(new Error("连接已中断"));
      return Promise.reject(new Error("ack lost"));
    }) as typeof fetch;
    await assert.rejects(() => stopAssistantTurn(), /未获旧版中继确认/);
    assert.equal(useAssistant.getState().busy, true);
    applyAssistantState({ items: [{ id: "ma-still-ran", ts: Date.now() + 50, role: "assistant", text: "已整理目录。" }], busy: false, ready: true, voice: false, reminders: [] });
    assert.equal(useAssistant.getState().busy, false);
    globalThis.fetch = savedLegacyFetch;

    const redGif = { name: "样稿.gif", mime: "image/gif", data: "R0lGODlhAQABgQAAAP///wAAAP8AACH5BAQAAAAALAAAAAABAAEAAAICVAIAOw==" };
    const blueGif = { name: "样稿.gif", mime: "image/gif", data: "R0lGODlhAQABgQAAAP///wAA/wAAACH5BAQAAAAALAAAAAABAAEAAAICVAIAOw==" };
    await assert.rejects(() => sendToAssistant("请看这张图片。", { images: [redGif] }), /ack lost|连不上/);
    legacyGetMode = "fail";
    await assert.rejects(() => sendToAssistant("请看这张图片。", { images: [redGif] }), /暂缓重发/);
    assert.equal(legacyGets, 1);
    assert.equal(legacyPosts, 1);
    legacyGetMode = "delivered";
    await sendToAssistant("请看这张图片。", { images: [redGif] });
    assert.equal(legacyGets, 2);
    assert.equal(legacyPosts, 1);

    await assert.rejects(() => sendToAssistant("请看这张图片。", { images: [redGif] }), /ack lost|连不上/);
    await assert.rejects(() => sendToAssistant("请看这张图片。", { images: [blueGif] }), /ack lost|连不上/);
    assert.notEqual(legacyCids.at(-1), legacyCids.at(-2));
  } finally {
    globalThis.fetch = origFetch;
  }
});
