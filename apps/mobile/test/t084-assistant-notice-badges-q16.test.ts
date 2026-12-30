import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AssistantItem } from "@herdr-pocket/protocol";

interface ResolveHookResult { url: string; shortCircuit?: boolean; }
interface LoadHookResult { format: string; source: string; shortCircuit?: boolean; }
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: { parentURL?: string }) => ResolveHookResult) => ResolveHookResult;
    load: (url: string, context: Record<string, unknown>, nextLoad: (u: string, c: Record<string, unknown>) => LoadHookResult) => LoadHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileT084NoticeBadgesShims__";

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
      if (specifier.endsWith("modules/pocket-native")) return { url: "virtual-t084:pocket-native", shortCircuit: true };
      if (virtualModules.has(specifier)) return { url: `virtual-t084:${specifier}`, shortCircuit: true };
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z0-9]+$/i.test(specifier) && context.parentURL) {
        for (const ext of [".ts", ".tsx"]) {
          try { return nextResolve(`${specifier}${ext}`, context); } catch { /* try next */ }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "virtual-t084:pocket-native") return { format: "module", source: "export default {};", shortCircuit: true };
      if (url.startsWith("virtual-t084:")) {
        const src = virtualModules.get(url.slice("virtual-t084:".length));
        if (src !== undefined) return { format: "module", source: src, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

test("Mobile Q16: reconnect snapshot missed badge, late local ack failure preserves remote ack, and stale replay preserves ack", async () => {
  await ensureShims();
  const { useSettings } = await import("../src/lib/store.ts");
  const { ackIncident, applyAssistantState, resetAssistantThreadFences, setAssistantWatching, upsertItem, useAssistant } = await import("../src/lib/assistant.ts");

  const makeNotice = (id = "item-n1", patch: Partial<AssistantItem> = {}, noticePatch: Record<string, unknown> = {}): AssistantItem => ({
    id,
    ts: Date.parse("2026-12-30T04:00:00Z"),
    role: "notice",
    text: "需要确认摘要",
    triageTier: 2,
    incidentKey: "case-q16-m",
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
      incidentKey: "case-q16-m",
      ...noticePatch,
    },
  });

  const origFetch = globalThis.fetch;
  try {
    setAssistantWatching(false);
    useSettings.setState({ server: "https://pocket.example.com", deviceId: "paired-a" });
    resetAssistantThreadFences("server-switch");

    const p0: AssistantItem = { id: "body-0", ts: Date.parse("2026-12-30T04:00:01Z"), role: "assistant", text: "校对记录" };
    const n1 = makeNotice();

    applyAssistantState({ items: [p0], busy: false, ready: true, voice: false, reminders: [] });
    assert.equal(useAssistant.getState().unread, 0);
    applyAssistantState({ items: [p0, n1], busy: false, ready: true, voice: false, reminders: [] });
    assert.equal(useAssistant.getState().unread, 1);
    upsertItem(n1);
    assert.equal(useAssistant.getState().unread, 1);

    let rejectAck!: (e: Error) => void;
    globalThis.fetch = (() => new Promise<Response>((_res, rej) => { rejectAck = rej; })) as typeof fetch;
    const ackP = ackIncident("case-q16-m", "app");
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(useAssistant.getState().unread, 0);
    const remoteAck = makeNotice("item-n1", { acknowledged: true, acknowledgedAt: Date.now() + 5, acknowledgedBy: "Other client" }, { acknowledged: true, acknowledgedAt: Date.now() + 5, acknowledgedBy: "Other client" });
    upsertItem(remoteAck);
    rejectAck(new Error("synthetic offline"));
    const res = await ackP;
    assert.equal(res.ok, false);
    assert.equal(useAssistant.getState().items.find((x) => x.id === "item-n1")?.acknowledged, true);
    assert.equal(useAssistant.getState().unread, 0);

    upsertItem(n1);
    assert.equal(useAssistant.getState().items.find((x) => x.id === "item-n1")?.acknowledged, true);
    assert.equal(useAssistant.getState().unread, 0);

    // 4. Paired out-of-window notice (len=121) clears when in-window sibling receives ack; in-window 2-item keeps item-level ack
    resetAssistantThreadFences("reset-clear");
    const nA = makeNotice("item-ma1");
    const nB = makeNotice("item-ma2");
    upsertItem(nA);
    upsertItem(nB);
    assert.equal(useAssistant.getState().unread, 2);
    upsertItem(makeNotice("item-ma1", { acknowledged: true, acknowledgedAt: nA.ts + 1 }, { acknowledged: true, acknowledgedAt: nA.ts + 1 }));
    assert.equal(useAssistant.getState().unread, 1);

    resetAssistantThreadFences("reset-clear");
    const baseTs = Date.parse("2026-12-30T04:00:00Z");
    upsertItem(makeNotice("item-mold", { ts: baseTs }, { ts: baseTs }));
    for (let i = 0; i < 119; i += 1) {
      upsertItem({ id: `mfill-${i}`, ts: baseTs + i + 1, role: "assistant", text: "进度" });
    }
    const tailSibling: AssistantItem = { id: "mtail-sib", ts: baseTs + 200, role: "assistant", text: "校对", incidentKey: "case-q16-m" };
    upsertItem(tailSibling);
    assert.equal(useAssistant.getState().unread, 1);
    upsertItem({ ...tailSibling, acknowledged: true, acknowledgedAt: baseTs + 201, acknowledgedBy: "合成确认" });
    assert.equal(useAssistant.getState().items.find((x) => x.id === "item-mold")?.acknowledged, true);
    assert.equal(useAssistant.getState().unread, 0);

    // 5. Q16 visibility contract: Mobile index.tsx only marks watched when main chat body is actually visible and non-empty
    const idxSrc = readFileSync(new URL("../src/app/(tabs)/index.tsx", import.meta.url), "utf8");
    assert.match(idxSrc, /const mainChatBodyVisible = Boolean\([\s\S]*focused && !mobileUiV3 && segment === "chat" && !phoneSheetLaunch\.open && !\(inCall && callOpen\) && loaded && hasChatItems/);
    assert.match(idxSrc, /setAssistantWatching\(mainChatBodyVisible\)/);
  } finally {
    globalThis.fetch = origFetch;
  }
});
