import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PHONE_GROUPS } from "../src/lib/phoneSettings.ts";
import {
  collectText, createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  findNodes, installMobileTsxHooks, type RenderedNode,
} from "./_tsxRenderHelper.mjs";

// Compile the real compact web shell, navigation strip and inbox selector. The
// leaf panes and stores are hermetic so the mobile gate needs no desktop install.
const host = createInteractiveReactHost();
const agents = [
  {
    key: "host/review",
    status: "blocked",
    deviceId: "host",
    interaction: { kind: "permission", source: "terminal", prompt: "Allow push?" },
  },
  { key: "host/plan", status: "working", deviceId: "host" },
];
const data = {
  agents: { host: agents },
  devices: { host: { id: "host", name: "电脑", kind: "host", online: true } },
  rooms: [], foldedGroups: [],
  mobileUiV3: true, defaultAgentMode: "chat", unread: 0, items: [] as unknown[], status: "idle",
  pendingRemoteFocus: { workbenchMode: "work", selectedAgentKey: agents[1]!.key },
  overview: { projects: [], totals: { needs_you: 2 } },
  needsYou: { items: [
    { source: "schedule", id: "schedule:standalone", deviceId: "host" },
    { source: "agent_blocked", id: "agent:host/review", agentKey: agents[0]!.key },
    { source: "schedule", id: "schedule:plan", agentKey: agents[1]!.key, itemId: "plan" },
  ] },
};
const store = `const store={use:f=>f(globalThis.__webPocket),get:()=>globalThis.__webPocket};`;
Object.assign(globalThis, { __webHost: host, __webPocket: data });
installMobileTsxHooks({
  namespace: "compact-phone-shell", transpileTs: true,
  stubs: {
    react: createVirtualReactHostSource("__webHost") + `export const Suspense="Suspense",lazy=()=>"Deferred";`,
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "lucide-react": `export const Bot="Icon",ChevronLeft="Icon",ChevronRight="Icon",ChevronDown="Icon",ChevronUp="Icon",
      Laptop="Icon",MessageSquare="Icon",PhoneCall="Icon",Settings="Icon",CalendarDays="Icon",GripHorizontal="Icon",
      LayoutGrid="Icon",MessageSquareText="Icon",MonitorDown="Icon",ArrowUp="Icon",Check="Icon",Clock="Icon",Folder="Icon",
      Monitor="Icon",Plus="Icon",Search="Icon",Users="Icon",X="Icon";`,
    "../components/PeerMessageRow": 'export const PeerNavigator={Provider:"PeerProvider"};',
    "../components/AssistantPhoneMemoTab": 'export const AssistantPhoneMemoTab="Memo";',
    "../components/StatusIndicator": 'export const StatusIndicatorGlyph="Status";',
    "../components/PocketUI": 'export const EmptyState="Empty",PocketButton="Button",PocketIconButton="Button",PocketModal="Modal",PocketBadge="Badge",PocketInput="Input",fs=n=>n,useToast=()=>()=>{};',
    "./PocketUI": 'export const EmptyState="Empty",PocketButton="Button",PocketIconButton="Button",PocketModal="Modal",PocketBadge="Badge",PocketInput="Input",fs=n=>n,useToast=()=>()=>{};',
    "../components/QuotaAlertDock": 'export const QuotaAlertDock="Dock";',
    "../components/ProductBrandAvatar": 'export const ProductBrandAvatar="Brand";',
    "../components/MascotAndVendor": 'export const XiaoyangOrb="Portrait",VendorAvatar="Avatar";',
    "../components/TeaHouseSurface": 'export const TeaHouseFullStage="Stage",TeaHouseSideCardPanel="SideCard",TeaHouseModals="Dialogs";',
    "../lib/uiStateSync": store + 'export const syncedUiStateStore=store,recordLocalFocusPosition=()=>{};',
    "../lib/assistant": store + 'export const assistantStore=store,useTeaHouseEnabled=()=>false,ackAssistantIncident=async()=>({ok:true});',
    "../lib/assistantPhoneState": store + 'export const assistantPhoneStore=store,setAssistantPhoneOpen=()=>{};',
    "../lib/phoneMemoStore": 'export const setPendingPhoneMemoResume=()=>{};',
    "../lib/phoneNavigation": 'export const launchPhoneSection=()=>{};',
    "../lib/teaHouse": store + 'export const teaHouseStore=store,getTotalTeaUnread=()=>0,stopTeaHouse=()=>{};',
    "../lib/store": store + 'export const liveStore=store,settingsStore=store,updateSettings=()=>{},allAgents=s=>Object.values(s).flat(),STATUS_LABEL={},agentSpace=()=>"",agentTitle=a=>a.key,relTime=()=>"";',
    "../lib/voiceCall": store + 'export const voiceCallStore=store;',
    "../lib/projectBotClient": store + 'export const projectBotStore=store,loadProjectBotOverview=async()=>{},openProjectBotDrawer=()=>{};',
    "../lib/botCollaborationClient": store + `export const botCollaborationStore=store,loadNeedsYouSnapshot=async()=>{},
      loadBotRooms=async()=>{},setWebActiveBotRoomId=()=>{},NEEDS_YOU_SOURCE_LABELS={},
      buildLocalNeedsYouFallback=()=>({items:[]}),NEEDS_YOU_DEFAULT_ACTIONS={};`,
    "./ExperimentalAssistantHubWeb": 'export const ExperimentalAssistantHubWeb="Assistant";',
    "./MobileProjectPickerModal": 'export const MobileProjectPickerModal="ProjectPicker";',
    "./MobileQuotaQuickSwitchWeb": 'export const MobileQuotaQuickSwitchSheetWeb="QuotaSheet",MobileQuotaStatusDotWeb="QuotaDot";',
    "./PhoneSettingsWeb": 'export const PhoneSettingsWeb="Preferences";',
    "./PhoneCalendarWeb": 'export const PhoneCalendarWeb="Calendar";',
    "../lib/portalClient": 'export const openPortalSurface=()=>{};',
    "../shell/agentInfo": 'export const canUseChatUi=()=>true,hasWorkingSubagents=()=>false;',
    "../shell/spaceIcon": 'export const SpaceTileIcon="Space";',
    "../views/AgentsView": 'export const CreateAgentModal="Create";',
    "./MobileSmartSearchPanel": 'export const MOBILE_SEARCH_PLACEHOLDER="搜索",MobileSmartSearchPanel="Results";',
    "./MobileAgentsTab": 'export const MobileAgentsTab="Sessions";',
    "./MobileAgentDetail": 'export const MobileAgentDetail="Detail";',
    "./MobileDevicesTab": 'export const MobileDevicesTab="Devices";',
    "./MobileSettingsTab": 'export const MobileSettingsTab="Preferences";',
    "../views/AssistantView": 'export const AssistantView="Assistant";',
    "../styles/mobile-v3.css": "export {};",
    "./phoneLayout.css": "export {};",
  },
});

const { MobileAppShell } = await import(new URL("../../desktop/src/mobile/MobileAppShell.tsx", import.meta.url).href);
function mount() {
  host.reset();
  const events: string[] = [];
  const props = {
    tab: "assistant", selectedAgentKey: null as string | null, fontSize: "14px",
    onTab: (next: string) => { props.tab = next; events.push(next); },
    onSelectAgent: (key: string | null) => { props.selectedAgentKey = key; events.push(key ?? "back"); },
  };
  function draw() {
    const tree = host.render(MobileAppShell, props);
    host.flushEffects();
    return tree;
  }
  function get(id: string) {
    const nodes = findNodes(draw(), n => n.tag === id || n.props["data-testid"] === id);
    assert.equal(nodes.length, 1, id);
    return nodes[0]!;
  }
  function act(id: string, callback = "onClick", ...args: string[]) {
    const fn = get(id).props[callback];
    assert.equal(typeof fn, "function");
    (fn as (...args: string[]) => void)(...args);
  }
  return { props, events, draw, get, act };
}

test("web: a remote focus change never opens a detail; manual handoff has one deterministic Back and 4-tab Settings keeps dock", () => {
  data.mobileUiV3 = true;
  data.status = "idle";
  data.items = [];
  const { props, events, act, get, draw } = mount();
  draw();
  act("mp-exp-tab-agents");
  events.length = 0;
  const next = agents[1]!.key;
  data.pendingRemoteFocus.selectedAgentKey = next;
  act("mp-exp-scope-trigger");
  // A newer remote message cannot silently retarget the already visible action.
  data.pendingRemoteFocus.selectedAgentKey = agents[0]!.key;
  assert.deepEqual(events, []);
  act("phone-handoff");
  assert.equal(props.selectedAgentKey, next);
  const before = events.slice();
  for (const agent of agents) {
    data.pendingRemoteFocus.selectedAgentKey = agent.key;
    assert.equal((get("Detail").props.agent as typeof agent).key, next);
    assert.equal(findNodes(draw(), n => n.tag === "nav").length, 0);
  }
  assert.deepEqual(events, before);
  act("Detail", "onBack");
  assert.equal(props.tab, "agents");
  assert.equal(props.selectedAgentKey, null);
  act("mp-exp-tab-settings");
  assert.equal(props.tab, "settings");
  assert.equal(findNodes(draw(), n => n.tag === "nav").length, 1, "4-tab dock stays visible on Tab 4 设置");
  act("Preferences", "onBack");
  assert.equal(props.tab, "agents");
});

test("web: a handoff that has returned to the shell since the scope panel opened never navigates", () => {
  data.mobileUiV3 = true;
  const { act, draw, events } = mount();
  const target = agents[1]!;
  data.pendingRemoteFocus.selectedAgentKey = target.key;
  draw();
  act("mp-exp-tab-agents");
  events.length = 0;
  act("mp-exp-scope-trigger");
  data.agents.host = agents.map(a => a.key === target.key ? { ...a, exitedToShell: true } : a);
  try {
    act("phone-handoff");
    assert.deepEqual(events, []);
  } finally {
    data.agents.host = agents;
  }
});

test("web: only actionable rows contribute to the badge; 4-tab dock exposes 设置 directly and active calls sit above dock", () => {
  data.mobileUiV3 = true;
  data.items = [];
  data.status = "ready";
  const { get, draw, act, props } = mount();
  const badge = () => collectText([get("mp-exp-badge-agents")]);
  assert.equal(badge(), "2", "a real bound failure and the blocked agent, not standalone runs or opaque project totals");
  data.items = [{ id: "plan", notice: { kind: "reminder", taskId: "plan", acknowledged: true } }];
  assert.equal(badge(), "1");
  const bar = get("experimental-mobile-tabbar");
  assert.equal(findNodes([bar], n => n.tag === "button").length, 4);
  assert.equal(findNodes([bar], n => n.tag === "Assistant").length, 0);
  assert.equal(findNodes(draw(), n => n.tag === "Assistant").length, 1);
  assert.match(collectText([bar]), /会话.*助理.*设备.*设置/);
  assert.doesNotMatch(collectText([bar]), /更多/);
  act("mp-exp-tab-agents");
  const banners = findNodes(draw(), (n: RenderedNode) => n.props.className === "between mp-call-banner");
  assert.equal(banners.length, 1);
  (banners[0]!.props.onClick as () => void)();
  assert.equal(props.tab, "assistant");
  data.status = "idle";
  assert.equal(findNodes(draw(), n => n.props.className === "between mp-call-banner").length, 0);
});

test("web: cancelling a query restores the measured queue without a focus tooltip covering its button", () => {
  data.mobileUiV3 = true;
  data.status = "idle";
  data.items = [];
  const { act, draw, get } = mount();
  act("mp-exp-tab-agents");
  const trigger = "mp-exp-search-toggle";
  const list = "mp-exp-sessions-scroll";
  const scroll = get(list);
  const queue = findNodes(draw(), n => n.props.className === "mp-v3-list" && !!n.props.ref)[0]!;
  const viewport = { scrollTop: 0, getBoundingClientRect: () => ({ top: 0 }) };
  const queueHeight = 2 * 44; // Two rows at minimum phone touch height.
  (queue.props.ref as { current: unknown }).current = {
    getBoundingClientRect: () => ({ bottom: queueHeight - viewport.scrollTop }),
  };
  (scroll.props.ref as { current: unknown }).current = viewport;
  const move = (y: number) => {
    viewport.scrollTop = y;
    (scroll.props.onScroll as (event: object) => void)({ currentTarget: viewport });
  };
  move(queueHeight - 1);
  assert.equal(findNodes(draw(), n => n.props["data-testid"] === "experimental-web-queue-pill").length, 0);
  move(queueHeight);
  get("experimental-web-queue-pill");
  act(trigger);
  (get("mp-exp-search-input").props.onChange as (event: object) => void)({ target: { value: "确认" } });
  draw();
  viewport.scrollTop = 0;
  act("mp-exp-search-cancel");
  const restored = get(trigger);
  assert.equal(viewport.scrollTop, queueHeight);
  get("experimental-web-queue-pill");
  assert.equal(restored.props.tooltip, undefined);
  assert.equal(restored.props["aria-label"], "搜索会话");
});

test("short phone settings use a whole-row scrollport without shrinking tap targets", () => {
  const css = readFileSync(new URL("../../desktop/src/mobile/phoneLayout.css", import.meta.url), "utf8");
  const grid = css.slice(css.indexOf("@container preferences"));
  const pitch = Number(/--touch-row:\s*(\d+)px/.exec(css)?.[1]);
  assert.ok(pitch >= 44, "preserve phone touch height");
  assert.match(grid, /max-height:\s*round\(down,\s*100cqh,\s*var\(--touch-row\)\)/);
  assert.match(grid, /scroll-snap-type:\s*y mandatory/);
  assert.match(grid, /\.phone-hero\s*\{[^}]*2 \* var\(--touch-row\)[^}]*scroll-snap-align:\s*start/);
  assert.match(grid, /\.phone-group h2\s*\{[^}]*line-height:\s*var\(--touch-row\)[^}]*scroll-snap-align:\s*start/);
  assert.match(grid, /\.phone-group \.phone-setting-row\s*\{[^}]*scroll-snap-align:\s*start/);
  assert.match(css, /\.phone-group \.phone-setting-row\s*\{[^}]*min-height:\s*var\(--touch-row\)/);
  assert.match(grid, /\.phone-group \.phone-inset\s*\{[^}]*border:\s*none/, "separators cannot add to the row height");
  assert.match(grid, /\.phone-hero \.phone-choice\s*\{[^}]*scroll-snap-align:\s*start/, "second half of the card must be a snap target");
  assert.match(grid, /\.phone-hero,\s*\.phone-group \.phone-inset\s*\{[^}]*overflow:\s*clip/, "overflow hidden would swallow child snap targets");
  const counts = /height < calc\(\d+px \+ (\d+) \* \d+px \+ (\d+) \* (\d+)px\)/.exec(grid);
  assert.ok(counts, "the breakpoint must account for the groups and touch rows");
  assert.equal(Number(counts[1]), PHONE_GROUPS.length);
  assert.equal(Number(counts[2]), PHONE_GROUPS.flatMap(group => group.rows).length);
  assert.equal(Number(counts[3]), pitch);
});
