/**
 * Deterministic unit & interactive component regression tests for Mobile Collab Bot Space Binding:
 * - `collectMobileAvailableSpaces` multi-host dedup, online-first sorting & offline linked-space retention
 * - `createMobilePhoneSpecialist` (with & without `linkedSpaces`) and `updateMobileProjectBot` PATCH persistence
 * - Interactive `MobileCollabBotSpacePicker`, `MobileCollabBotLinkedSpaceChips`, and `MobileCollabBotSpaceEditorCard`
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, CollabBotLinkedSpace, Device, ProjectBotRecord, SpaceInfo } from "@herdr-pocket/protocol";
import {
  collectText, createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  createVirtualZustandSource, findNodes, installMobileTsxHooks, type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
const liveState: { devices: Record<string, Device>; agents: Record<string, Agent[]> } = {
  devices: {
    "dev-mac": { id: "dev-mac", name: "设计主工作站", kind: "host", online: true, createdAt: 1, lastSeenAt: 10 },
    "dev-linux": { id: "dev-linux", name: "构建服务器", kind: "host", online: false, createdAt: 2, lastSeenAt: 5 },
  },
  agents: {
    "dev-mac": [
      { key: "dev-mac/hc:t1", deviceId: "dev-mac", source: "hc", localId: "t1", harness: "claude-code", title: "前端卡片", spaceId: "sp-web", spaceName: "前端空间", cwd: "/workspace/web", status: "working", isShell: false, updatedAt: 100 },
      { key: "dev-mac/hc:t2", deviceId: "dev-mac", source: "hc", localId: "t2", harness: "codex", title: "接口排查", where: "网关空间 / Core", cwd: "/workspace/api", status: "blocked", isShell: false, updatedAt: 200 },
      { key: "dev-mac/hc:sh", deviceId: "dev-mac", source: "hc", localId: "sh", harness: "sh", title: "zsh", spaceName: "终端", isShell: true, status: "idle", updatedAt: 50 },
    ],
    "dev-linux": [
      { key: "dev-linux/hc:t3", deviceId: "dev-linux", source: "hc", localId: "t3", harness: "codex", title: "离线构建", spaceId: "sp-build", spaceName: "构建空间", cwd: "/workspace/build", status: "idle", isShell: false, updatedAt: 30 },
    ],
  },
};

Object.assign(globalThis, { mobileSpaceHost: host, mobileSpaceLive: liveState });

const storeStub = `
export const useSettings = { getState: () => ({ server: "https://pocket.example.com", deviceId: "viewer-1" }), setState: () => {} };
export const useLive = (sel) => typeof sel === "function" ? sel(globalThis.mobileSpaceLive) : globalThis.mobileSpaceLive;
useLive.getState = () => globalThis.mobileSpaceLive;
`;

installMobileTsxHooks({
  namespace: "b32-mobile-bot-space-binding",
  stubs: {
    react: createVirtualReactHostSource("mobileSpaceHost"),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native": "export const StyleSheet={create:o=>o,hairlineWidth:1},View='view',Pressable='button',TextInput='input';",
    "react-native-paper": "export const Text='text';",
    "@expo/vector-icons": "export const MaterialCommunityIcons='icon';",
    "../theme/tokens": "export const fonts={bodySemi:'s',bodyBold:'b'},radius={pill:999,md:12};",
    "./auth": "export const loadToken=async()=>'tok-demo';",
    "../lib/auth": "export const loadToken=async()=>'tok-demo';",
    "./store": storeStub,
    "../lib/store": storeStub,
    "./mock": "export const isMockServer=()=>false;",
    "../lib/format": "export const agentSpace=(a)=>{if(!a?.where)return null;const i=a.where.indexOf(' / ');return (i>=0?a.where.slice(0,i):a.where).trim()||null;};",
  },
});

const { PROJECT_BOT_API_PREFIX, PROJECT_BOT_OVERVIEW_PATH, UNBOUND_BOT_REPO } = await import("@herdr-pocket/protocol");
const {
  createMobilePhoneSpecialist, normalizeMobileBotRecord, updateMobileProjectBot,
} = await import("../src/lib/mobileProjectBotClient.ts");
const {
  MobileCollabBotLinkedSpaceChips, MobileCollabBotSpaceEditorCard, MobileCollabBotSpacePicker,
  buildMobileLinkedSpaceSettingsPatch, collectMobileAvailableSpaces,
} = await import("../src/components/MobileCollabBotSpacePicker.tsx");
const { resolveActiveSpaceScope } = await import("../src/lib/mobileProjectLocator.ts");

const palette = {
  ink: "#111", muted: "#666", surface: "#fff", surface2: "#f5f5f5", surface3: "#eee",
  divider: "#ddd", accentText: "#e11d48", accentContainer: "#ffe4ea", accentBorder: "#fda4af",
  primary: "#e11d48", onPrimary: "#fff", error: "#dc2626",
} as never;

test("collectMobileAvailableSpaces merges spaces.list + live agents, skips shells, and retains offline linked spaces", () => {
  const cachedSpaces: Record<string, readonly SpaceInfo[]> = {
    "dev-mac": [{ id: "sp-web", name: "前端空间", folder: "/workspace/web", tabs: 1, terminals: 2 }],
  };
  const alreadyLinked: CollabBotLinkedSpace[] = [
    { deviceId: "dev-ghost", spaceId: "sp-old", spaceName: "历史离线空间", cwd: "/workspace/old" },
  ];
  const opts = collectMobileAvailableSpaces(liveState.devices, liveState.agents, cachedSpaces, alreadyLinked);
  assert.deepEqual(opts.map((o) => o.space.spaceName), ["前端空间", "网关空间", "构建空间", "历史离线空间"]);
  assert.equal(opts[0]?.sessionCount, 2);
  assert.equal(opts[0]?.deviceOnline, true);
  assert.equal(opts[2]?.deviceOnline, false);
  assert.equal(opts[3]?.detached, true);
});

test("mobile client creates specialist with linkedSpaces & updates linkedSpaces via PATCH", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const sampleSpaces: CollabBotLinkedSpace[] = [
    { deviceId: "dev-mac", spaceId: "sp-web", spaceName: "前端空间", cwd: "/workspace/web" },
  ];
  const fetchImpl: typeof fetch = async (url, init) => {
    const reqPath = new URL(String(url)).pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: reqPath, body });
    if (reqPath === PROJECT_BOT_API_PREFIX && method === "POST") {
      return new Response(JSON.stringify({ bot: { ...body, color: "#E11D48", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1 } }), { status: 201 });
    }
    if (reqPath === `${PROJECT_BOT_API_PREFIX}/bot-space-1` && method === "PATCH") {
      return new Response(JSON.stringify({
        bot: { projectId: "bot-space-1", name: "空间助手", repoPath: UNBOUND_BOT_REPO, color: "#E11D48", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 2, linkedSpaces: body.linkedSpaces },
      }), { status: 200 });
    }
    if (reqPath === PROJECT_BOT_OVERVIEW_PATH) {
      return new Response(JSON.stringify({ generatedAt: 1, llmCalls: 0, activeProjectId: null, totalProjects: 0, totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 }, projects: [] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };

  const created = await createMobilePhoneSpecialist(
    { name: "空间助手", specialty: "跟进空间进展", projectId: "bot-space-1", confirmed: true, assistantId: "main", linkedSpaces: sampleSpaces },
    { server: "https://pocket.example.com", token: "tok", fetchImpl, current: () => true },
  );
  assert.equal(created.linkedSpaces?.length, 1);
  assert.equal(created.linkedSpaces?.[0]?.spaceName, "前端空间");

  const updated = await updateMobileProjectBot(
    "bot-space-1",
    { linkedSpaces: [...sampleSpaces, { deviceId: "dev-mac", spaceName: "网关空间", cwd: "/workspace/api" }] },
    { server: "https://pocket.example.com", token: "tok", fetchImpl },
  );
  assert.deepEqual(updated.linkedSpaces?.map((s) => s.spaceName), ["前端空间", "网关空间"]);
  assert.equal(calls.some((c) => c.method === "PATCH" && c.path === `${PROJECT_BOT_API_PREFIX}/bot-space-1`), true);

  const normalized = normalizeMobileBotRecord({ projectId: "b2", name: "B2", repoPath: UNBOUND_BOT_REPO, linkedSpaces: sampleSpaces });
  assert.equal(normalized?.linkedSpaces?.length, 1);
});

test("MobileCollabBotSpacePicker toggles multi-select spaces & MobileCollabBotLinkedSpaceChips triggers space jump", async () => {
  host.reset();
  let selected: CollabBotLinkedSpace[] = [];
  const renderPicker = () =>
    host.render(MobileCollabBotSpacePicker, {
      palette,
      value: selected,
      onChange: (next: CollabBotLinkedSpace[]) => { selected = next; },
    });

  let tree: RenderedNode[] = renderPicker();
  const webOption = findNodes(tree, (n) => n.props.testID === "mobile-collab-space-picker-option-sp-web")[0];
  assert.ok(webOption, "expected 前端空间 option");
  (webOption.props.onPress as () => void)();
  assert.deepEqual(selected.map((s) => s.spaceName), ["前端空间"]);

  tree = renderPicker();
  assert.ok(collectText(tree).includes("已选 1/12"));
  const apiOption = findNodes(tree, (n) => n.props.testID === "mobile-collab-space-picker-option-网关空间")[0];
  assert.ok(apiOption, "expected 网关空间 option");
  (apiOption.props.onPress as () => void)();
  assert.deepEqual(selected.map((s) => s.spaceName), ["前端空间", "网关空间"]);

  // Clicking linked space chip invokes jump callback
  const jumped: CollabBotLinkedSpace[] = [];
  const chipsTree = host.render(MobileCollabBotLinkedSpaceChips, {
    palette,
    spaces: selected,
    onPressSpace: (sp: CollabBotLinkedSpace) => jumped.push(sp),
  });
  const chip = findNodes(chipsTree, (n) => n.props.testID === "mobile-collab-space-chip-sp-web")[0];
  assert.ok(chip);
  (chip.props.onPress as () => void)();
  assert.equal(jumped.length, 1);
  assert.equal(jumped[0]?.spaceId, "sp-web");

  // Editor card mounts cleanly for existing bot
  const bot: ProjectBotRecord = {
    projectId: "bot-1", name: "前端助理", repoPath: UNBOUND_BOT_REPO, color: "#E11D48",
    soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1,
    linkedSpaces: [selected[0]!],
  };
  const editorTree = host.render(MobileCollabBotSpaceEditorCard, { bot, palette });
  assert.ok(findNodes(editorTree, (n) => n.props.testID === "mobile-collab-space-editor-bot-1").length === 1);
});

test("buildMobileLinkedSpaceSettingsPatch aligns conflicting hostFilter so resolveActiveSpaceScope preserves cross-host jump", () => {
  const target: CollabBotLinkedSpace = { deviceId: "dev-linux", spaceId: "sp-build", spaceName: "构建空间", cwd: "/workspace/build" };

  // When current hostFilter locks to dev-mac, jumping to dev-linux must realign hostFilter to dev-linux
  const crossHostPatch = buildMobileLinkedSpaceSettingsPatch(target, "dev-mac");
  assert.deepEqual(crossHostPatch, {
    activeSpaceScope: { space: "构建空间", deviceId: "dev-linux" },
    hostFilter: "dev-linux",
  });

  // Verify real resolveActiveSpaceScope does NOT clear the newly persisted scope
  const resolved = resolveActiveSpaceScope({
    saved: crossHostPatch.activeSpaceScope,
    hostFilter: crossHostPatch.hostFilter ?? null,
    snapshotReady: true,
    directory: [
      {
        key: "构建空间", name: "构建空间", deviceId: "dev-linux", deviceName: "构建服务器",
        duplicateAcrossDevices: false, count: 1, blocked: 0, working: 0, unreadDone: 0, completed: 0,
        latestTs: 30, repoNames: [], hostNames: ["构建服务器"], deviceIds: ["dev-linux"], tone: "neutral",
      },
    ],
  });
  assert.equal(resolved.shouldClearSaved, false);
  assert.deepEqual(resolved.active, { space: "构建空间", deviceId: "dev-linux" });

  // Same-host or null hostFilter keeps hostFilter untouched
  assert.deepEqual(buildMobileLinkedSpaceSettingsPatch(target, null), {
    activeSpaceScope: { space: "构建空间", deviceId: "dev-linux" },
  });
  assert.deepEqual(buildMobileLinkedSpaceSettingsPatch(target, "dev-linux"), {
    activeSpaceScope: { space: "构建空间", deviceId: "dev-linux" },
  });
});
