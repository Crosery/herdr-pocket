import test from "node:test";
import { verifyAcpReadOwnership } from "./_v0347AcpCacheContract.ts";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

import assert from "node:assert/strict";
import {
  collectText, createInteractiveReactHost, createVirtualReactHostSource,
  createVirtualJsxRuntimeSource, findNodes,
} from "./_tsxRenderHelper.mjs";
import type { AcpHarnessInfoView } from "@herdr-pocket/protocol";

const host = createInteractiveReactHost();
const fixture = {
  state: { config: { name:"助理", executionMode:"acp", models:[], providers:[], warnings:[],
    acp: { deviceId:"work", harness:"codex", model:"Studio Alpha" } }, tests: {} },
  writes: [] as unknown[],
  client: null as unknown,
};
Object.assign(globalThis, { __acpHost:host, __acpFixture:fixture });
const components = (...names:string[]) => names.map(n => `export const ${n}="${n}";`).join("\n");
const configModule = `
  const f = globalThis.__acpFixture;
  export const useAssistantConfig = fn => fn(f.state);
  export const changeConfig = async next => { f.writes.push(next); };
  export const useConfigWatch = () => {}, loadConfig = async () => {};
  export const modelKey = m => m.model, PROTOCOL_LABEL = {}, providerName = () => "", testModel = async () => {};
  export const { fetchAcpHarnesses, fetchAcpModels, getAcpCatalogClearGen, getAcpModelsRetryAfterMs,
    getCachedAcpHarnesses, getCachedAcpModelsMap, subscribeAcpCatalogCache } = f.client;
`;
installMobileTsxHooks({ namespace: "acp-viewer", stubs: {
  react:createVirtualReactHostSource("__acpHost"),
  "react/jsx-runtime":createVirtualJsxRuntimeSource(),
  "react/jsx-dev-runtime":createVirtualJsxRuntimeSource(),
  "react-native":components("Pressable","ScrollView","TextInput","View"),
  "react-native-paper":components("Text"),
  "expo-router":'export const router={},Stack={Screen:"Header"};',
  "@expo/vector-icons":components("MaterialCommunityIcons"),
  "../../components/ui":components("Card","HarnessAvatar","PageBackground","SectionHeader"),
  "../../components/rows":components("Row","RowDivider","Toggle"),
  "../../components/configParts":components("ConfigSnackbar","ConfirmDialog","LoadState","Note","Pill","WarningCard"),
  "../../components/pocket":components("PocketButton","PocketSpinner","RowAction"),
  "../../components/AddModelSheet":components("AddModelSheet"),
  "../../components/ModelBrandIcon":components("ModelBrandIcon"),
  "../../components/MobileConfigKeyboardFrame":`export const CONFIG_SCROLL_FRAME_STYLE={flex:1},useConfigScrollBottomPad=()=>0,MobileConfigKeyboardFrame="MobileConfigKeyboardFrame";`,
  "../../lib/assistantConfig":configModule, "./assistantConfig":configModule,
  "../../lib/format":'export const relTime=()=>"";',
  "../../lib/modelErrors":'export const modelErrorText=()=>"";',
  "../../theme/theme":"export const usePalette=()=>({});",
  "../../theme/tokens":"export const fonts={},radius={},space={},statusColors=()=>({});",
} });

const { createMobileAcpCatalogClient } = await import("../src/lib/acpCatalogClient.ts");

test("mobile: an authoritative ACP refusal fences old model and directory reads", async () => {
  await verifyAcpReadOwnership(requestApi => createMobileAcpCatalogClient({
    requestApi, getServer: () => "https://pocket.example.com", isDemo: () => false,
    mockHarnesses: async () => ({deviceId:null,harnesses:[]}),
    mockModels: async harness => ({deviceId:null,harness,models:[]}),
  }));
});

test("mobile: a mounted settings pane drops live, seeded and current options on revocation and rejects old presses", async () => {
  const row: AcpHarnessInfoView = { id:"codex", label:"Codex", available:true, health:"healthy",
    command:"codex", args:[], supportsModelSelect:true, supportsSessionResume:true,
    models:[{id:"Studio Alpha"},{id:"Studio Beta"}] };
  const client = createMobileAcpCatalogClient({
    getServer: () => "https://pocket.example.com", isDemo: () => false,
    mockHarnesses: async () => ({deviceId:null,harnesses:[]}),
    mockModels: async harness => ({deviceId:null,harness,models:[]}),
    requestApi: async <T>(path:string):Promise<T> => {
      const deviceId = new URL(path,"https://pocket.example.com").searchParams.get("deviceId");
      const next = deviceId==="work" ? {...row} : {...row,models:[{id:"Travel"}],health:"healthy"};
      return (path.includes("/models") ? { deviceId, harness:next.id, models:next.models, health:next.health }
        : {deviceId, harnesses:[next]}) as T;
    },
  });
  fixture.client=client;
  await client.fetchAcpHarnesses("work");
  await client.fetchAcpHarnesses("laptop");
  const {default:ModelsScreen}=await import("../src/app/assistant-config/models.tsx");
  const render=()=>host.render(ModelsScreen);
  try {
    render(); host.flushEffects();
    const first=render(); host.flushEffects();
    const presses=findNodes(first,n=>n.tag==="Pressable" && /^(Studio Beta|默认模型)$/.test(collectText(n.children)));
    assert.equal(presses.length,2);
    row.health="quota_exhausted";row.models=[];row.available=false;
    await client.fetchAcpModels("codex","work",true);
    for(const item of presses) (item.props.onPress as ()=>void)();
    assert.deepEqual(fixture.writes,[]);
    const denied=render(); host.flushEffects();
    assert.doesNotMatch(collectText(denied),/Studio Beta|Studio Alpha|默认模型/u);
    assert.match(collectText(denied),/额度已用尽/u);
    fixture.state.config.acp.deviceId="laptop";
    fixture.state.config.acp.model="";
    const next=render(); host.flushEffects();
    assert.match(collectText(next),/Travel/u);
    assert.doesNotMatch(collectText(next),/Studio Beta|额度已用尽/u);
    // Same key, new visit. A deferred callback from the old pane cannot
    // submit even if this computer has since recovered successfully.
    row.available=true; row.health="healthy";row.models=[{id:"Studio Gamma"}];
    await client.fetchAcpModels("codex","work",true);
    fixture.state.config.acp.deviceId="work";
    const back=render();host.flushEffects();
    assert.match(collectText(back),/Studio Gamma/u);
    for(const item of presses) (item.props.onPress as ()=>void)();
    assert.deepEqual(fixture.writes,[]);
    const recovered=findNodes(back,n=>n.tag==="Pressable"&&collectText(n.children)==="Studio Gamma");
    assert.equal(recovered.length,1);
    (recovered[0]!.props.onPress as ()=>void)();
    assert.equal(fixture.writes.length,1);
  } finally { host.reset(); }
});
