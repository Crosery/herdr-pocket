import assert from "node:assert/strict";
import test from "node:test";
import {
  collectText, createDesktopInteractiveHost, createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource, findNodes, installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";

const host = createDesktopInteractiveHost();
const target = "http://localhost/official";
const source = "https://pocket.example.com";
const state = { server: source, phase: "idle", applied: [] as string[], enrolled: 0, transfers: 0 };
Object.assign(globalThis, {
  window: new EventTarget(), __POCKET_OFFICIAL_RELAY_URL__: target, __settingsSwitch: state, __settingsReact: host,
});
installDesktopTsxHooks({
  namespace: "settings-official-switch",
  stubs: {
    react: createVirtualDesktopReactSource("__settingsReact"),
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    "./PocketUI": `
      export const PocketButton="button", PocketBadge="span", PocketInput="input", PocketSelect="selector";
      export const PocketCheckbox="choice", PocketIconButton="button", useToast=()=>()=>{};
    `,
    "lucide-react": `
      export const ArrowLeft="i", ArrowRight="i", Check="i", CheckCircle2="i", ChevronDown="i", CircleUserRound="i",
        Cloud="i", Copy="i", KeyRound="i", LogOut="i", Monitor="i", RefreshCw="i", ShieldCheck="i",
        ArrowRightLeft="i", Laptop="i", Server="i", Trash2="i", Wifi="i";
    `,
    "../lib/bridge": `export const copyToClipboard=()=>false, defaultDeviceName=()=>"Viewer", isH5Web=()=>true, openExternalUrl=()=>{};`,
    "../lib/mock": `export const isMockServer=()=>false;`,
    "../lib/store": `
      const s=globalThis.__settingsSwitch;
      export const settingsStore={get:()=>s,use:f=>f(s)}, liveStore={use:f=>f({link:"online",devices:{}})};
    `,
    "../shell/ShellSidebar": `export const classifyServerMode=()=>({mode:"relay",label:"中继"});`,
    "../lib/serverProfiles": `
      export const serverProfilesStore={use:f=>f({profiles:[],pendingOffline:[]})}, officialMigrationEndpoint=()=>false;
      export const queuePendingOfflineHost=()=>{}, removePendingOfflineHost=()=>{}, removeServerProfile=()=>{},
        snapshotCurrentServerProfile=()=>{}, switchToServerProfile=()=>{}, fetchServerProfileHosts=async()=>[];
      export function runOneClickServerMigration(){globalThis.__settingsSwitch.transfers++;}
    `,
    "../lib/relay": `
      const s=globalThis.__settingsSwitch;
      export const normalizeServer=x=>x, getActiveToken=()=>null;
      export async function applyAuthenticatedPairResponse(server,pair){s.applied.push(server);s.server=server;s.deviceId=pair.device.id;}
    `,
    "../lib/officialServerAuth": `
      const s=globalThis.__settingsSwitch, target=globalThis.__POCKET_OFFICIAL_RELAY_URL__;
      export const appAuthReturn="", prepareBrowserLogin=()=>{}, officialServerAddress=s=>s;
      export const officialServerAuth={
        subscribe(){}, checkExpiry(){}, cancel(){if(s.phase!=="signedIn")s.phase="idle";},
        probe(server){if(server===target)s.phase="ready";}, start(){s.phase="checking";},
        snapshot(){return s.phase==="idle"?{phase:"idle"}:{phase:s.phase,server:target,providers:["github"],
          ...(s.phase==="signedIn"?{account:{name:"Viewer",linked:["github"],provider:"github",expiresAt:Date.now()}}:{})};},
        async enrollViewer(owner,name,apply){s.enrolled++;await apply(target,{device:{id:"new-viewer",name}});},
      };
    `,
  },
});
const { ServerSettingsAccess } = await import("../src/components/ServerMigrationPanel.tsx");

test("设置官方入口可取消，登录成功保留原连接，明确确认后才切服且不触发迁移", (t) => {
  t.after(() => host.reset());
  function render() {
    const nodes = host.render(ServerSettingsAccess, {server: state.server});
    host.flushEffects();
    return nodes;
  }
  function click(id: string) {
    const [node] = findNodes(render(), (n: any) => n.props["data-testid"] === id);
    assert.ok(node, id);
    assert.ok(!node.props.disabled);
    node.props.onClick({stopPropagation() {}});
  }
  click("official-quick-switch-btn");
  render();
  click("official-quick-switch-back");
  assert.equal(state.server, source);
  click("official-quick-switch-btn");
  render();
  click("official-login-github");
  render();
  assert.equal(state.phase, "checking");
  state.phase = "signedIn";
  assert.match(collectText(render()), /仍在使用原服务器/);
  assert.equal(state.server, source);
  assert.equal(state.enrolled, 0);
  assert.deepEqual(state.applied, []);
  click("official-connect-viewer");
  assert.equal(state.enrolled, 1);
  assert.deepEqual(state.applied, [target]);
  assert.equal(state.transfers, 0);
});
