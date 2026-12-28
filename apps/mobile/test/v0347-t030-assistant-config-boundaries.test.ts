import assert from "node:assert/strict";
import test from "node:test";
import { createVirtualZustandSource, installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

function deferred<T>() {
  let settle!: (result: T) => void;
  const promise = new Promise<T>(resolve => { settle = resolve; });
  return { promise, settle };
}

const old = { id: "base", text: "修改前" };
const other = { id: "call", text: "通话专用" };
const local = {
  server: "mock://demo", deviceId: "first",
  rotate: () => {},
  patches: [] as unknown[],
  read: async () => [old, other],
  save: async (text: string | null) => ({ id: "base", text: text ?? old.text }),
};
Object.assign(globalThis, { __phoneConfigBoundaries: local });
const session = "const s=globalThis.__phoneConfigBoundaries;";
installMobileTsxHooks({
  namespace: "phone-config-boundaries", transpileTs: true,
  stubs: {
    react: "export const useCallback=f=>f;",
    "expo-router": "export const useFocusEffect=()=>{};",
    zustand: createVirtualZustandSource(),
    "./store": session + `
      export const useLive={getState:()=>({devices:{}})};
      export const useSettings={getState:()=>s,subscribe:listener=>{
        s.rotate=()=>{const prev={...s};s.deviceId=s.deviceId==="first"?"second":"first";listener(s,prev)};
      }};`,
    "./auth": "export function loadToken(){throw Error('local only')}",
    "./assistantWorkspace": "export const syncAssistantWorkspace=()=>{};",
    "./assistant": "export const applyMobileOnboardingPresets=()=>{};",
    "./mobileAssistantOnboarding": "export const markLocalAssistantOnboardingDismissed=()=>{};",
    "./mock": "export const isMockServer=()=>true;",
    "./mockConfig": session + `
      export const mockConfig={restart(){},view:async()=>({rev:0}),
        prompts:()=>s.read(),savePrompt:(id,text)=>s.save(text),
        change:async patch=>{s.patches.push(patch);return {...patch,rev:patch.rev+1}}};`,
  },
});
const api = await import("../src/lib/assistantConfig.ts");

test("a late list response cannot revert a saved or reset base, and adjacent prompts are unchanged", async () => {
  await api.loadPrompts();
  const initial = local.read;
  for (const text of ["语气简洁", null]) {
    const reading = deferred<typeof old[]>();
    local.read = () => reading.promise;
    const pending = api.loadPrompts();
    if (text === null) await api.resetPrompt("base");
    else await api.savePrompt("base", text);
    reading.settle([{ ...old, text: "过期快照" }, other]);
    await pending;
    assert.deepEqual(api.useAssistantConfig.getState().prompts, [{ ...old, text: text ?? old.text }, other]);
  }
  local.read = initial;
});

test("a portrait edit queued before a pairing switch does not send even after switching back", async () => {
  await api.loadConfig();
  const stale = api.changeConfig({ name: "上一台设备" }).then(() => "", e => (e as Error).message);
  local.rotate();
  local.rotate();
  assert.ok((await stale).includes("切换"));
  assert.deepEqual(local.patches, []);
  await api.changeConfig({ name: "新设备" });
  assert.deepEqual(local.patches, [{ rev: 0, name: "新设备" }]);
});

test("a delayed prompt acknowledgement cannot install an old profile on the new pairing", async () => {
  await api.loadPrompts();
  const initial = local.save;
  const writing = deferred<typeof old>();
  local.save = () => writing.promise;
  const done = api.savePrompt("base", "上个连接").then(() => "", e => (e as Error).message);
  local.rotate();
  await api.loadPrompts();
  writing.settle({ id: "base", text: "过期回执" });
  assert.ok((await done).includes("切换"));
  assert.deepEqual(api.useAssistantConfig.getState().prompts, [old, other]);
  local.save = initial;
});
