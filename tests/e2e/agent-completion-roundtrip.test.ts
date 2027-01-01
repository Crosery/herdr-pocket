/**
 * Real mobile row + detail effect -> in-process JSON transport -> Host RPC /
 * HcAdapter -> published snapshot -> mobile triage and rendered row. No live
 * terminal, Expo runtime, network relay, or device required.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Agent, ClientFrame, ServerFrame } from "@herdr-pocket/protocol";
import { HcAdapter, type HcTerminal } from "../../apps/hostd/src/hc.ts";
import { Host } from "../../apps/hostd/src/host.ts";
import { openAgentGuarded } from "../../apps/mobile/src/lib/mobileNavGuard.ts";
import { isAgentUnreadDone, partitionSessionsTriageCore } from "../../apps/mobile/src/lib/mobileProjectLocator.ts";
import { sameAgentRowFields } from "../../apps/mobile/src/lib/mobileRenderStability.ts";
import {
  createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  findNodes, installMobileTsxHooks,
} from "../../apps/mobile/test/_tsxRenderHelper.mjs";

const hostId = "completion-host";
const renderer = createInteractiveReactHost();
const live = {
  link: "online", hasSnapshot: true,
  agents: { [hostId]: [] as Agent[] },
  devices: { [hostId]: { name: "工作机", online: true } },
};
const bridge = {
  live, params: {} as { key?: string },
  call: (_to: string, _method: string, _params: unknown): Promise<void> => Promise.reject(new Error("no host")),
};
const globalState = globalThis as Record<string, unknown>;
globalState.completionRenderer = renderer;
globalState.completionBridge = bridge;

const settings = `
  export const useLive = pick => pick(globalThis.completionBridge.live);
  const state = { hydrated: true, textScale: 1, mobileUiV3: true, server: "https://pocket.example.com" };
  export const useSettings = pick => pick(state);
  useSettings.getState = () => state;
`;
const leaf = (...names: string[]) => names.map(n => `export const ${n} = "${n}";`).join("\n");
installMobileTsxHooks({
  namespace: "completion",
  stubs: {
    react: createVirtualReactHostSource("completionRenderer"),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": leaf("View", "Pressable", "TextInput") + "export const StyleSheet = {hairlineWidth: 1};",
    "react-native-paper": leaf("Text"),
    "react-native-reanimated": "export const Easing = {bezier: () => t => t};",
    "@expo/vector-icons": leaf("MaterialCommunityIcons"),
    "react-native-safe-area-context": "export const useSafeAreaInsets = () => ({top:0,left:0,right:0,bottom:0});",
    "expo-router": `
      export const useLocalSearchParams = () => globalThis.completionBridge.params;
      export const useNavigation = () => ({});
      export const Stack = {Screen: "Screen"};
    `,
    "expo-router/react-navigation": "export const useHeaderHeight = () => 0;",
    "@tanstack/react-query": "export const useQuery = () => ({});",
    "../lib/store": settings, "../../lib/store": settings,
    "../lib/mobileSessionEventsCache": "export function prefetchMobileSessionEvents() {}",
    "../lib/mobileTapHook": "export function notifyMobileTap() {}",
    "../theme/pocketMotion": `
      export const useReducedMotionFlag = () => true, useAppActiveFlag = () => true, POCKET_MOTION_MS = {};
      export function triggerCommitHaptic() {} export function resolveMotionDuration() { return 0; }
    `,
    "./StatusIndicatorGlyph": leaf("StatusIndicatorGlyph"),
    "./routerReadiness": "export const mobileRouter = {};",
    "../../lib/routerReadiness": "export const mobileRouter = {};",
    "../../lib/mobilePhoneSessionActivity": "export function recordPhoneSessionView() {}",
    "../../lib/relay": "export const call = (...args) => globalThis.completionBridge.call(...args); export function pingNow() {}",
    "../../lib/uiStateSync": `
      export function recordMobileAgentViewMode() {} export function recordMobileFocusPosition() {}
      export function useSyncedUiState() {} export const resolveMobileAgentSurfaceMode = () => "terminal";
    `,
    "../../lib/useKeyboardState": "export function useKeyboardState() {} export function bumpKeyboardShowSeq() {}",
    "../../theme/theme": "export const usePalette = () => ({});",
    "../../components/chat": leaf("ChatView"),
    "../../components/detail": leaf("Composer", "InfoView", "TerminalView"),
    "../../components/experimental/ExperimentalSessionChrome": leaf("MemoExperimentalSessionChrome"),
    "../../components/MobileFileViewer": leaf("MobileFileBrowser", "MobileFileViewerModal"),
    "../../components/AgentDetailTopChrome": leaf("AgentDetailTopChrome"),
    "../../components/MobilePortalModal": leaf("MobilePortalBanner", "MobilePortalModal") + "export const useAgentPortals = () => ({items:[]});",
    "../../components/PocketKeyboardAvoidingView": leaf("PocketKeyboardAvoidingView"),
    "../../components/subagents": leaf("Breadcrumb", "SubagentList"),
    "../../components/ui": leaf("EmptyState", "HarnessAvatar", "PageBackground", "PocketToast", "SendPill", "StatusPill"),
    "../../components/pocket": leaf("PocketButton", "PocketSegmented", "PocketSpinner"),
    "../../components/icons": leaf("CuteIcon"),
  },
});
const { MobileSessionRow } = await import("../../apps/mobile/src/components/MobileSessionRow.tsx");
const { default: AgentDetail } = await import("../../apps/mobile/src/app/agent/[key].tsx");
const { makePalette } = await import("../../apps/mobile/src/theme/tokens.ts");

test("opening an AGY completed row syncs just that turn, preserves its result and leaves unread siblings grouped across a host reload", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-completion-"));
  const terminals: HcTerminal[] = ["selected", "sibling"].map(address => ({
    address, state: "live", argv: ["agy"], cwd: "/workspace/demo", turn: 1,
    status: { app: "antigravity", state: "done", msg: "已完成检查" }, labels: {},
  }));
  const frames: ClientFrame[] = [];
  const tasks: Promise<void>[] = [];
  type Rpc = Extract<ServerFrame, { type: "rpc" }>;
  const requests: Rpc[] = [];
  async function start() {
    const host = new Host({
      config: { deviceId: hostId, server: "https://pocket.example.com", token: "fixture", name: "工作机" },
      autoStartUniflo: false, directBootstrapPath: null, restoreStatePath: join(dir, "restore.json"),
    });
    const local = host as unknown as { publishNow(): void; handleRpc(frame: Rpc): Promise<void> };
    // Only the hc service boundary is substituted; real list/label/watermark
    // logic operates on detached copies, so an optimistic update cannot fake persistence.
    host.hc = new HcAdapter(join(dir, "no-external-cli"));
    Object.assign(host.hc, {
      snapshotWithMeta: async () => null,
      read: async () => ({ text: "" }),
      async oneShot(method: string, params: { terminal: string; labels: Record<string, string> }) {
        if (method === "terminal.list") return { result: { terminals: structuredClone(terminals) } };
        assert.equal(method, "terminal.label");
        const terminal = terminals.find(x => x.address === params.terminal)!;
        terminal.labels = { ...terminal.labels, ...params.labels };
        return { result: {} };
      },
    });
    Object.assign(host, { ws: {
      readyState: WebSocket.OPEN, close() {},
      send(json: string) {
        const frame: ClientFrame = JSON.parse(json);
        frames.push(frame);
        if (frame.type === "agents") live.agents[hostId] = frame.agents;
      },
    } });
    bridge.call = (to, method, params) => {
      assert.equal(to, hostId);
      assert.equal(method, "agent.seen");
      const request: Rpc = JSON.parse(JSON.stringify({ type: "rpc", id: "seen", from: "phone", method, params }));
      requests.push(request);
      const task = local.handleRpc(request);
      tasks.push(task);
      return task;
    };
    await host.hc.list();
    local.publishNow();
    return host;
  }
  function row(agent: Agent, expectedStatus: "已完成" | "空闲") {
    renderer.reset();
    const tree = renderer.render(MobileSessionRow, {
      agent, online: true, palette: makePalette(false),
      onPress: (target: Agent) => openAgentGuarded({
        push(route) { bridge.params = route.params; },
      }, { key: target.key }),
    });
    const button = findNodes(tree, n => n.props.accessibilityRole === "button")[0];
    // Compare the status field, not a coincidental word in the title or completion preview.
    assert.equal(button.props.accessibilityLabel.split("，")[1], expectedStatus);
    return button;
  }
  const done = () => partitionSessionsTriageCore(live.agents[hostId], () => true).done;
  let host: Host | undefined;
  t.after(() => {
    renderer.reset();
    host?.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  host = await start();
  const before = done();
  assert.equal(before.length, terminals.length);
  assert.ok(before.every(agent => isAgentUnreadDone(agent)));
  const target = before.find(agent => agent.localId === "selected")!;
  row(target, "已完成").props.onPress();
  assert.equal(bridge.params.key, target.key);
  renderer.reset();
  renderer.render(AgentDetail, {});
  renderer.flushEffects();
  await Promise.all(tasks);
  assert.deepEqual(requests.map(r => r.params), [{ agent: target.key, turn: target.turn }]);
  assert.deepEqual(frames.filter(f => f.type === "rpc_result"), [{ type: "rpc_result", id: "seen", result: { ok: true } }]);
  assert.deepEqual(terminals.map(x => x.labels), [{ "herdr.seen": String(target.turn) }, {}]);

  function checkReadback() {
    const {done: unread, rest, needsYou, working} = partitionSessionsTriageCore(live.agents[hostId], () => true);
    assert.deepEqual(unread.map(agent => agent.localId), ["sibling"]);
    assert.deepEqual(rest.map(agent => agent.localId), ["selected"]);
    assert.equal(needsYou.length + working.length, 0);
    assert.equal(isAgentUnreadDone(unread[0]!), true);
    row(unread[0]!, "已完成");
    const seen = rest[0]!;
    assert.equal(seen.key, target.key);
    assert.equal(seen.turn, target.turn);
    assert.equal(seen.preview, terminals[0]!.status!.msg);
    assert.equal(seen.status, "idle");
    assert.equal(seen.lastTurnDone, true);
    assert.equal(isAgentUnreadDone(seen), false);
    assert.equal(sameAgentRowFields(target, seen), false);
    row(seen, "空闲");
  }
  checkReadback();
  host.stop();
  live.agents[hostId] = [];
  host = await start();
  checkReadback();
});
