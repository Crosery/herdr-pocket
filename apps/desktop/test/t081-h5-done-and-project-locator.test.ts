/**
 * T-081C Regression Suite: H5 / HarmonyOS Mobile Completed ("已完成") Restoration,
 * Two-Step Project Locator ("哪个项目的哪个会话"), Smart Space Auto-Collapse,
 * and 76-Session / 23-Project Real-Browser Acceptance.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import type { Agent, Device } from "@herdr-pocket/protocol";
import {
  AUTO_COLLAPSE_SPACE_COUNT_THRESHOLD,
  AUTO_COLLAPSE_SPACE_TOTAL_THRESHOLD,
  agentTab,
  buildProjectDirectory,
  buildSessionRowSubtitle,
  classifyDisplaySessionGroup,
  formatMobileProjectLabel,
  isCompletedSession,
  isSpaceDirectoryRowFolded,
  loadPersistedMobileLocatorState,
  matchesMobileProjectSelection,
  resetPersistedMobileLocatorMemoryForTests,
  savePersistedMobileLocatorState,
  shouldAutoCollapseSpaceDirectory,
  summarizeSessionCounts,
} from "../src/mobile/mobileSessionFilters.ts";
import {
  buildWebSessionRowMeta,
  partitionWebSessions,
  resolveWebSessionStatusKey,
} from "../src/mobile/experimentalSessionsTriage.ts";
import { findHeadlessChromeBinary, reserveLoopbackPort } from "./_headlessBrowserHelper.mjs";
import { launchRenderer } from "./_v0347Renderer.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, "..");

type AgentFixture = Agent & { lastTurnDone?: boolean };

const BLOCKED_INTERACTION = {
  kind: "permission" as const,
  source: "terminal" as const,
  prompt: "允许运行发布构建？",
};

function make76SessionWorkload(): { devices: Record<string, Device>; agents: AgentFixture[] } {
  const devices: Record<string, Device> = {
    h1: { id: "h1", name: "Mac Studio", kind: "host", online: true, createdAt: 1000, lastSeenAt: 9000 },
    h2: { id: "h2", name: "Linux Build", kind: "host", online: true, createdAt: 1000, lastSeenAt: 9000 },
    h3: { id: "h3", name: "Offline Air", kind: "host", online: false, createdAt: 1000, lastSeenAt: 3000 },
  };
  const now = 1_700_000_000_000;
  const agents: AgentFixture[] = [];
  let idx = 0;
  const add = (
    projIndex: number,
    status: Agent["status"],
    extra: Partial<AgentFixture> = {},
  ) => {
    idx += 1;
    const proj = `proj-${String(projIndex).padStart(2, "0")}`;
    const deviceId = extra.deviceId ?? (projIndex % 3 === 0 ? "h2" : "h1");
    const tab = extra.where ? extra.where : `${proj} / tab-${idx}`;
    agents.push({
      key: `${deviceId}/s-${idx}`,
      deviceId,
      deviceName: devices[deviceId]!.name,
      id: `s-${idx}`,
      localId: `s-${idx}`,
      source: "hc",
      harness: "claude",
      status,
      interaction: status === "blocked" ? BLOCKED_INTERACTION : undefined,
      where: tab,
      title: extra.title ?? `会话 ${idx}`,
      cwd: extra.cwd ?? `/workspace/repos/${proj}`,
      preview: extra.preview ?? `摘要 ${idx}`,
      updatedAt: now - idx * 1_000,
      statusSince: now - idx * 1_000,
      ...extra,
    });
  };

  // 2 blocked (proj-01, proj-02)
  add(1, "blocked", { title: "审批生产迁移", where: "proj-01 / 发版台" });
  add(2, "blocked", { title: "确认依赖升级", where: "proj-02 / 审批" });
  // 4 working (proj-01, proj-03, proj-04, proj-05)
  add(1, "working", { title: "编译移动端包", where: "proj-01 / 构建" });
  add(3, "working", { title: "索引代码库", where: "proj-03 / 索引" });
  add(4, "working", { title: "跑端到端测试", where: "proj-04 / 回归" });
  add(5, "working", { title: "分析性能日志", where: "proj-05 / 性能" });
  // 6 unread done (proj-06..proj-11)
  for (let p = 6; p <= 11; p += 1) {
    add(p, "done", { title: `未读完成任务 ${p}`, preview: `已完成检查 #${p}` });
  }
  // 9 idle + lastTurnDone: true (proj-12..proj-14, 3 per project, including named tabs in proj-14)
  add(12, "idle", { lastTurnDone: true, title: "重构权限模块", where: "proj-12 / 权限" });
  add(12, "idle", { lastTurnDone: true, title: "补充单元测试", where: "proj-12 / 单测" });
  add(12, "idle", { lastTurnDone: true, title: "更新文档", where: "proj-12 / 文档" });
  add(13, "idle", { lastTurnDone: true, title: "优化启动耗时", where: "proj-13 / 启动" });
  add(13, "idle", { lastTurnDone: true, title: "清理旧配置", where: "proj-13 / 配置" });
  add(13, "idle", { lastTurnDone: true, title: "修复断线重连", where: "proj-13 / 重连" });
  add(14, "idle", {
    lastTurnDone: true,
    title: "调整对话样式",
    where: "proj-14 / 酒馆",
    cwd: "/workspace/special-tavern/mobile",
    preview: "已输出最终样式补丁",
  });
  add(14, "idle", {
    lastTurnDone: true,
    title: "调整对话样式",
    where: "proj-14 / 3",
    cwd: "/workspace/special-tavern/desktop",
    preview: "等待验收",
  });
  add(14, "idle", { lastTurnDone: true, title: "检查暗色对比度", where: "proj-14 / 暗色" });

  // 50 plain idle sessions spread across proj-15..proj-23
  for (let i = 0; i < 50; i += 1) {
    const p = 15 + (i % 9); // proj-15 .. proj-23
    add(p, "idle", { title: `空闲历史 ${i + 1}`, preview: "" });
  }
  // 3 offline (including 1 offline lastTurnDone -> must NOT be completed)
  add(20, "idle", { deviceId: "h3", lastTurnDone: true, title: "离线已完成不计入" });
  add(21, "done", { deviceId: "h3", title: "离线未读不计入" });
  add(22, "idle", { deviceId: "h3", title: "离线空闲" });
  // 1 shell done + 1 dormant lastTurnDone -> must NOT be completed
  add(1, "done", { isShell: true, title: "zsh 终端" });
  add(2, "idle", { dormant: true, lastTurnDone: true, title: "休眠槽位" });

  assert.equal(agents.length, 76);
  return { devices, agents };
}

describe("T-081C pure logic: 76 sessions / 23 projects, completed restoration, project directory & collapse", () => {
  test("recognizes 15 completed sessions (unread done + online lastTurnDone) and excludes offline/shell/dormant", () => {
    const { devices, agents } = make76SessionWorkload();
    const completed = agents.filter((a) => isCompletedSession(a, devices));
    assert.equal(completed.length, 15);
    assert.equal(completed.some((a) => !devices[a.deviceId]?.online), false);
    assert.equal(completed.some((a) => a.isShell || a.dormant), false);

    const summary = summarizeSessionCounts(agents, devices);
    assert.deepEqual(
      { total: summary.total, blocked: summary.blocked, working: summary.working, active: summary.active, done: summary.done },
      { total: 76, blocked: 2, working: 4, active: 6, done: 15 },
    );

    const tavern = agents.find((a) => a.where === "proj-14 / 酒馆")!;
    assert.equal(classifyDisplaySessionGroup(tavern, devices), "done");
    assert.equal(resolveWebSessionStatusKey(tavern, true), "done");
    assert.equal(resolveWebSessionStatusKey(tavern, false), "offline");
  });

  test("partitionWebSessions produces dedicated done bucket (unread done first) without disturbing needsYou/working/rest", () => {
    const { devices, agents } = make76SessionWorkload();
    const part = partitionWebSessions(agents, devices);
    assert.equal(part.needsYou.length, 2);
    assert.equal(part.working.length, 4);
    assert.equal(part.done.length, 15);
    assert.equal(part.rest.length, 76 - 2 - 4 - 15);

    // First 6 entries in done must be unread status === "done", followed by 9 idle + lastTurnDone
    assert.equal(part.done.slice(0, 6).every((a) => a.status === "done"), true);
    assert.equal(part.done.slice(6).every((a) => a.status === "idle" && Boolean((a as AgentFixture).lastTurnDone)), true);
  });

  test("buildProjectDirectory ranks 23 projects (blocked > working > done > recent) and filters by name/path/host", () => {
    const { devices, agents } = make76SessionWorkload();
    const dir = buildProjectDirectory(agents, devices);
    assert.equal(new Set(dir.map((d) => d.space)).size, 23);
    assert.deepEqual(dir.slice(0, 2).map((d) => d.space), ["proj-01", "proj-02"]);
    assert.deepEqual(dir.slice(2, 5).map((d) => d.space), ["proj-03", "proj-04", "proj-05"]);

    const proj14 = dir.find((d) => d.space === "proj-14")!;
    assert.equal(proj14.done, 3);
    assert.equal(proj14.unreadDone, 0);
    assert.equal(proj14.count, 3);
    assert.equal(proj14.duplicateAcrossDevices, false);
    assert.ok(proj14.repoHint?.includes("special-tavern"));

    // Search by project name, repo directory hint, and host name
    assert.deepEqual(buildProjectDirectory(agents, devices, "proj-14").map((d) => d.space), ["proj-14"]);
    assert.deepEqual(buildProjectDirectory(agents, devices, "special-tavern").map((d) => d.space), ["proj-14"]);
    const linuxProjects = buildProjectDirectory(agents, devices, "Linux Build");
    assert.ok(linuxProjects.length >= 6 && linuxProjects.every((d) => d.deviceNames.includes("Linux Build")));
  });

  test("splits duplicate project names across devices (公司Mac vs 家里Mac VOD开发) and persists locator state per server", () => {
    const devices: Record<string, Device> = {
      office: { id: "office", name: "公司Mac", kind: "host", online: true, createdAt: 1000, lastSeenAt: 9000 },
      home: { id: "home", name: "家里Mac", kind: "host", online: true, createdAt: 1000, lastSeenAt: 9000 },
    };
    const mk = (deviceId: string, id: string, space: string, title: string, extra: Partial<AgentFixture> = {}): AgentFixture => ({
      key: `${deviceId}/${id}`,
      deviceId,
      deviceName: devices[deviceId]!.name,
      id,
      localId: id,
      source: "hc",
      harness: "claude",
      status: "idle",
      where: `${space} / ${id}`,
      title,
      cwd: `/workspace/${deviceId}/${space}`,
      updatedAt: 10_000,
      statusSince: 10_000,
      ...extra,
    });
    const agents: AgentFixture[] = [
      mk("office", "vod-1", "VOD开发", "公司端流媒体发布", { lastTurnDone: true }),
      mk("home", "vod-2", "VOD开发", "家里端播放器调试", { lastTurnDone: true }),
      mk("office", "solo-1", "独有项目", "单机项目任务"),
    ];

    const dir = buildProjectDirectory(agents, devices);
    const vodEntries = dir.filter((d) => d.space === "VOD开发");
    assert.equal(vodEntries.length, 2, "duplicate project across 2 devices must split into 2 independent entries");
    assert.equal(vodEntries.every((d) => d.duplicateAcrossDevices), true);
    assert.deepEqual(vodEntries.map((d) => d.deviceName).sort(), ["公司Mac", "家里Mac"]);
    assert.equal(formatMobileProjectLabel(vodEntries.find((d) => d.deviceId === "office")!), "VOD开发 · 公司Mac");

    const solo = dir.find((d) => d.space === "独有项目")!;
    assert.equal(solo.duplicateAcrossDevices, false);
    assert.equal(formatMobileProjectLabel(solo), "独有项目");

    // Searching by host name isolates 公司Mac's projects cleanly
    const byOffice = buildProjectDirectory(agents, devices, "公司Mac");
    assert.equal(byOffice.every((d) => d.deviceId === "office"), true);
    assert.equal(byOffice.some((d) => d.space === "VOD开发"), true);

    // Selection strictly filters by (deviceId, space) — zero cross-device leak
    const officeSel = { space: "VOD开发", deviceId: "office" };
    const matched = agents.filter((a) => matchesMobileProjectSelection(a, officeSel));
    assert.deepEqual(matched.map((a) => a.key), ["office/vod-1"]);

    // Server-scoped localStorage persistence & isolation
    const prevStorage = globalThis.localStorage;
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, String(v)); },
        removeItem: (k: string) => { store.delete(k); },
        clear: () => store.clear(),
      },
      configurable: true,
      writable: true,
    });
    try {
      resetPersistedMobileLocatorMemoryForTests();
      const sA = "https://office.pocket.example.com";
      const sB = "https://home.pocket.example.com";
      savePersistedMobileLocatorState(sA, {
        spaceFilter: "VOD开发",
        spaceDeviceId: "office",
        doneOnly: true,
        activeOnly: false,
        groupMode: "status",
      });
      resetPersistedMobileLocatorMemoryForTests();
      assert.deepEqual(loadPersistedMobileLocatorState(sA), {
        spaceFilter: "VOD开发",
        spaceDeviceId: "office",
        doneOnly: true,
        activeOnly: false,
        groupMode: "status",
      });
      assert.deepEqual(loadPersistedMobileLocatorState(sB), {
        spaceFilter: null,
        spaceDeviceId: null,
        doneOnly: false,
        activeOnly: false,
        groupMode: "space",
      });
    } finally {
      resetPersistedMobileLocatorMemoryForTests();
      Object.defineProperty(globalThis, "localStorage", { value: prevStorage, configurable: true, writable: true });
    }
  });

  test("auto-collapses quiet spaces for >=6 projects & >=15 sessions, keeps small lists open, and supports 1-tap collapseAllSpaces", () => {
    assert.equal(
      shouldAutoCollapseSpaceDirectory({
        spaceCount: AUTO_COLLAPSE_SPACE_COUNT_THRESHOLD - 1,
        totalCount: 20,
        hasSearch: false,
        hasFilter: false,
      }),
      false,
    );
    assert.equal(
      shouldAutoCollapseSpaceDirectory({
        spaceCount: 8,
        totalCount: AUTO_COLLAPSE_SPACE_TOTAL_THRESHOLD - 1,
        hasSearch: false,
        hasFilter: false,
      }),
      false,
    );
    assert.equal(
      shouldAutoCollapseSpaceDirectory({ spaceCount: 23, totalCount: 76, hasSearch: false, hasFilter: false }),
      true,
    );

    // Pure idle space auto-collapses; active/unreadDone spaces stay open
    assert.equal(
      isSpaceDirectoryRowFolded({
        blocked: 0, working: 0, unreadDone: 0,
        autoCollapseDirectory: true, collapseAllSpaces: false, manualOverride: undefined, hasSearchOrFilter: false,
      }),
      true,
    );
    assert.equal(
      isSpaceDirectoryRowFolded({
        blocked: 0, working: 1, unreadDone: 0,
        autoCollapseDirectory: true, collapseAllSpaces: false, manualOverride: undefined, hasSearchOrFilter: false,
      }),
      false,
    );
    assert.equal(
      isSpaceDirectoryRowFolded({
        blocked: 0, working: 0, unreadDone: 1,
        autoCollapseDirectory: true, collapseAllSpaces: false, manualOverride: undefined, hasSearchOrFilter: false,
      }),
      false,
    );
    // 1-tap collapseAllSpaces collapses even active spaces unless manually expanded
    assert.equal(
      isSpaceDirectoryRowFolded({
        blocked: 1, working: 1, unreadDone: 1,
        autoCollapseDirectory: true, collapseAllSpaces: true, manualOverride: undefined, hasSearchOrFilter: false,
      }),
      true,
    );
    assert.equal(
      isSpaceDirectoryRowFolded({
        blocked: 1, working: 1, unreadDone: 1,
        autoCollapseDirectory: true, collapseAllSpaces: true, manualOverride: false, hasSearchOrFilter: false,
      }),
      false,
    );
  });

  test("distinguishes same-project sessions via agentTab, distinct cwd basename, preview, and 已完成 status", () => {
    const { devices, agents } = make76SessionWorkload();
    const tavern = agents.find((a) => a.where === "proj-14 / 酒馆")!;
    const tab3 = agents.find((a) => a.where === "proj-14 / 3")!;
    assert.equal(agentTab(tavern), "酒馆");
    assert.equal(agentTab(tab3), "3");

    const subA = buildSessionRowSubtitle(tavern, { showSpace: false, includePreview: true });
    const subB = buildSessionRowSubtitle(tab3, { showSpace: false, includePreview: true });
    assert.match(subA, /酒馆/);
    assert.match(subA, /mobile/);
    assert.match(subA, /已输出最终样式补丁/);
    assert.match(subB, /3/);
    assert.match(subB, /desktop/);
    assert.notEqual(subA, subB);

    const expMetaA = buildWebSessionRowMeta(tavern, { online: true, hostName: null, inNeedsYouSection: false });
    assert.equal(expMetaA.statusKey, "done");
    assert.equal(expMetaA.statusWord, "已完成");
    assert.match(expMetaA.plainSub, /酒馆/);
    assert.match(expMetaA.ariaLabel, /已完成/);
  });
});

function buildBrowserHarnessEntry(): string {
  return `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import * as Tooltip from "@radix-ui/react-tooltip";
import "/src/styles/tokens.css";
import "/src/styles/shell.css";
import "/src/styles/app.css";
import "/src/styles/mobile-parity.css";
import "/src/styles/mobile-v3.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/mobile-quick-sessions.css";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { MobileAppShell, type MobileTabId } from "/src/mobile/MobileAppShell.tsx";
import { liveStore, settingsStore } from "/src/lib/store.ts";

window.WebSocket = class {
  static OPEN = 1;
  readyState = 1;
  send() {}
  close() { this.readyState = 3; }
  addEventListener() {}
  removeEventListener() {}
};

const params = new URLSearchParams(location.search);
const theme = params.get("theme") === "light" ? "light" : "dark";
const server = params.get("server") || "https://t081-h5-qa.pocket.example.com";
const withVodDup = params.get("vod") === "1";
document.documentElement.dataset.theme = theme;

const devices = {
  h1: { id: "h1", name: "Mac Studio", kind: "host", online: true, createdAt: 1000, lastSeenAt: 9000 },
  h2: { id: "h2", name: "Linux Build", kind: "host", online: true, createdAt: 1000, lastSeenAt: 9000 },
  h3: { id: "h3", name: "Offline Air", kind: "host", online: false, createdAt: 1000, lastSeenAt: 3000 },
  ...(withVodDup ? {
    office: { id: "office", name: "公司Mac", kind: "host", online: true, createdAt: 1000, lastSeenAt: 9500 },
    home: { id: "home", name: "家里Mac", kind: "host", online: true, createdAt: 1000, lastSeenAt: 9500 },
  } : {}),
};

const now = Date.now();
const agents = [];
let idx = 0;
const add = (p, status, extra = {}) => {
  idx += 1;
  const proj = "proj-" + String(p).padStart(2, "0");
  const deviceId = extra.deviceId || (p % 3 === 0 ? "h2" : "h1");
  agents.push({
    key: deviceId + "/s-" + idx,
    deviceId,
    deviceName: devices[deviceId].name,
    id: "s-" + idx,
    localId: "s-" + idx,
    source: "hc",
    harness: "claude",
    status,
    interaction: status === "blocked" ? { kind: "permission", source: "terminal", prompt: "允许执行发布构建？" } : undefined,
    where: extra.where || (proj + " / tab-" + idx),
    title: extra.title || ("会话 " + idx),
    cwd: extra.cwd || ("/workspace/repos/" + proj),
    preview: extra.preview !== undefined ? extra.preview : ("摘要 " + idx),
    updatedAt: now - idx * 1000,
    statusSince: now - idx * 1000,
    ...extra,
  });
};

add(1, "blocked", { title: "审批生产迁移", where: "proj-01 / 发版台" });
add(2, "blocked", { title: "确认依赖升级", where: "proj-02 / 审批" });
add(1, "working", { title: "编译移动端包", where: "proj-01 / 构建" });
add(3, "working", { title: "索引代码库", where: "proj-03 / 索引" });
add(4, "working", { title: "跑端到端测试", where: "proj-04 / 回归" });
add(5, "working", { title: "分析性能日志", where: "proj-05 / 性能" });
for (let p = 6; p <= 11; p += 1) add(p, "done", { title: "未读完成任务 " + p, preview: "已完成检查 #" + p });
for (let i = 0; i < 3; i += 1) add(12, "idle", { lastTurnDone: true, title: "完成记录 A" + i });
for (let i = 0; i < 3; i += 1) add(13, "idle", { lastTurnDone: true, title: "完成记录 B" + i });
add(14, "idle", { lastTurnDone: true, title: "调整对话样式", where: "proj-14 / 酒馆", cwd: "/workspace/special-tavern/mobile", preview: "已输出最终样式补丁" });
add(14, "idle", { lastTurnDone: true, title: "调整对话样式", where: "proj-14 / 3", cwd: "/workspace/special-tavern/desktop", preview: "等待验收" });
add(14, "idle", { lastTurnDone: true, title: "检查暗色对比度", where: "proj-14 / 暗色" });
for (let i = 0; i < 50; i += 1) add(15 + (i % 9), "idle", { title: "空闲历史 " + (i + 1), preview: "" });
add(20, "idle", { deviceId: "h3", lastTurnDone: true, title: "离线已完成不计入" });
add(21, "done", { deviceId: "h3", title: "离线未读不计入" });
add(22, "idle", { deviceId: "h3", title: "离线空闲" });
add(1, "done", { isShell: true, title: "zsh 终端" });
add(2, "idle", { dormant: true, lastTurnDone: true, title: "休眠槽位" });
if (withVodDup) {
  agents.push({
    key: "office/vod-office-done",
    deviceId: "office",
    id: "vod-office-done",
    localId: "vod-office-done",
    source: "hc",
    harness: "claude",
    status: "idle",
    lastTurnDone: true,
    where: "VOD开发 / 推流",
    title: "公司端流媒体发布",
    cwd: "/workspace/office/vod",
    preview: "公司端发布已完成",
    updatedAt: now - 200,
    statusSince: now - 200,
  });
  agents.push({
    key: "office/vod-office-idle",
    deviceId: "office",
    id: "vod-office-idle",
    localId: "vod-office-idle",
    source: "hc",
    harness: "claude",
    status: "idle",
    where: "VOD开发 / 草稿",
    title: "公司端草稿会话",
    cwd: "/workspace/office/vod",
    preview: "",
    updatedAt: now - 400,
    statusSince: now - 400,
  });
  agents.push({
    key: "home/vod-home-done",
    deviceId: "home",
    id: "vod-home-done",
    localId: "vod-home-done",
    source: "hc",
    harness: "claude",
    status: "idle",
    lastTurnDone: true,
    where: "VOD开发 / 播放器",
    title: "家里端播放器调试",
    cwd: "/workspace/residence/vod",
    preview: "家里端调试已完成",
    updatedAt: now - 150,
    statusSince: now - 150,
  });
}

settingsStore.set((prev) => ({
  ...prev,
  server,
  deviceId: "phone-t081",
  theme,
  textScale: 1,
  showShells: false,
}));

const agentsByDevice = {};
for (const a of agents) {
  (agentsByDevice[a.deviceId] ||= []).push(a);
}

liveStore.set((prev) => ({
  ...prev,
  link: "online",
  devices,
  agents: agentsByDevice,
}));

window.__openedAgents = [];

function Harness() {
  const [tab, setTab] = useState<MobileTabId>("agents");
  const [selectedAgentKey, setSelectedAgentKey] = useState<string | null>(null);
  return (
    <Tooltip.Provider>
      <ToastProvider>
        <MobileAppShell
          tab={tab}
          onTab={setTab}
          selectedAgentKey={selectedAgentKey}
          onSelectAgent={(k) => {
            if (k) window.__openedAgents.push(k);
            setSelectedAgentKey(k);
          }}
          workbenchAgent={null}
          onOpenWorkbench={() => {}}
          onPairPhone={() => {}}
          onConnectRelay={() => {}}
          banner={null}
          overlays={null}
          fontSize="14px"
        />
      </ToastProvider>
    </Tooltip.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
window.__t081Ready = true;
`;
}

describe("T-081C real-browser E2E: 76 sessions / 23 projects on unified H5 Sessions Hub", () => {
  test("390x844 Dark + 320x680 Light unified H5: [已完成 15], project locator, space folding, VOD disambiguation & server isolation", async (t) => {
    const chrome = findHeadlessChromeBinary();
    if (!chrome) {
      assert.ok(!process.env.CI, "desktop CI must have a browser");
      t.skip("Chromium unavailable");
      return;
    }

    const port = await reserveLoopbackPort();
    const cacheDir = mkdtempSync(path.join(tmpdir(), "t081-vite-"));
    const harnessTsx = buildBrowserHarnessEntry();
    const vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir,
      configFile: false,
      logLevel: "silent",
      esbuild: { jsx: "automatic" },
      define: { __POCKET_TARGET__: JSON.stringify("web"), __APP_VERSION__: JSON.stringify("test") },
      resolve: {
        alias: { "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts") },
      },
      server: { host: "127.0.0.1", port, strictPort: true, hmr: false },
      optimizeDeps: { include: ["react-dom/client"] },
      plugins: [
        {
          name: "t081-h5-harness",
          enforce: "pre",
          resolveId(source) {
            if (source === "/__t081_harness__.tsx") return source;
          },
          load(id) {
            if (id === "/__t081_harness__.tsx") return harnessTsx;
          },
          configureServer(devServer) {
            devServer.middlewares.use((req, res, next) => {
              const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
              if (pathname !== "/") return next();
              res.setHeader("content-type", "text/html; charset=utf-8");
              res.end(
                '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head><body style="margin:0;padding:0;height:100vh;overflow:hidden;"><div id="root" style="height:100%;display:flex;flex-direction:column;"></div><script type="module" src="/__t081_harness__.tsx"></script></body></html>',
              );
            });
          },
        },
      ],
    });
    await vite.listen();
    t.after(async () => {
      await vite.close();
      rmSync(cacheDir, { recursive: true, force: true });
    });

    const page = await launchRenderer(chrome);
    try {

    // Polling cadence while waiting for Page.navigate to commit a fresh JS context.
    const NAV_POLL_INTERVAL_MS = 40;
    const NAV_TIMEOUT_MS = 20_000;
    const baseUrl = `http://127.0.0.1:${port}/`;
    const navigateAndWait = async (url: string, readyExpr: string, timeoutMs = NAV_TIMEOUT_MS) => {
      try {
        await page.evalJson(`window.__t081PreNav = true`);
      } catch {
        // Initial about:blank may not have a script context yet.
      }
      await page.send("Page.navigate", { url });
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          if (await page.evalJson(`Boolean(!window.__t081PreNav && (${readyExpr}))`)) return;
        } catch {
          // Ignore transient "Execution context was destroyed" while navigation commits.
        }
        await new Promise((r) => setTimeout(r, NAV_POLL_INTERVAL_MS));
      }
      throw new Error(`Timed out waiting after navigate(${url}) for: ${readyExpr}`);
    };

    const openProjectPicker = async () => {
      await page.evalJson(`document.querySelector('[data-testid="mp-exp-scope-trigger"]')?.click()`);
      await page.waitFor(`!!document.querySelector('[data-testid="mp-exp-scope-open-projects"]')`);
      await page.evalJson(`document.querySelector('[data-testid="mp-exp-scope-open-projects"]')?.click()`);
      await page.waitFor(`!!document.querySelector('[data-testid="mobile-project-picker-search"]')`);
    };

    const typeProjectSearch = async (query: string) => {
      await page.evalJson(`(() => {
        const input = document.querySelector('[data-testid="mobile-project-picker-search"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, ${JSON.stringify(query)});
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    };

    // --- 1) 390x844 Dark Unified H5 Sessions Hub (76 sessions / 23 projects) ---
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await navigateAndWait(
      `${baseUrl}?theme=dark`,
      '!!window.__t081Ready && !!document.querySelector(\'[data-testid="mp-exp-done-section"]\')',
    );

    const darkInitial = (await page.evalJson(`(() => {
      const vw = window.innerWidth;
      const doneSec = document.querySelector('[data-testid="mp-exp-done-section"]');
      const doneRows = [...(doneSec?.querySelectorAll('[data-testid^="mp-exp-session-row-"]') || [])];
      const doneText = doneSec?.textContent || "";
      return {
        overflowX: document.documentElement.scrollWidth > vw,
        doneHeader: doneSec?.querySelector('.mp-v3-sec-head')?.textContent?.trim() || "",
        doneRowCount: doneRows.length,
        hasTavern: doneText.includes("酒馆"),
        hasPlainIdleInDone: doneText.includes("空闲历史 1"),
        hasOfflineInDone: doneText.includes("离线已完成不计入") || doneText.includes("离线未读不计入"),
        hasShellInDone: doneText.includes("zsh 终端"),
        hasDormantInDone: doneText.includes("休眠槽位"),
      };
    })()`)) as {
      overflowX: boolean;
      doneHeader: string;
      doneRowCount: number;
      hasTavern: boolean;
      hasPlainIdleInDone: boolean;
      hasOfflineInDone: boolean;
      hasShellInDone: boolean;
      hasDormantInDone: boolean;
    };

    assert.equal(darkInitial.overflowX, false, "Zero horizontal overflow at 390x844");
    assert.equal(darkInitial.doneHeader, "已完成 · 15");
    assert.equal(darkInitial.doneRowCount, 15, "Done section must list all 15 online non-shell non-dormant completed sessions");
    assert.equal(darkInitial.hasTavern, true);
    assert.equal(darkInitial.hasPlainIdleInDone, false);
    assert.equal(darkInitial.hasOfflineInDone, false);
    assert.equal(darkInitial.hasShellInDone, false);
    assert.equal(darkInitial.hasDormantInDone, false);

    // Space grouping toggle & per-space fold/expand roundtrip on the unified hub
    await page.evalJson(`document.querySelector('button[aria-label="按空间分组"]')?.click()`);
    await page.waitFor(`document.querySelectorAll('.mp-v3-space-row').length > 0`);
    const beforeFoldCount = (await page.evalJson(`document.querySelectorAll('[data-testid^="mp-exp-session-row-"]').length`)) as number;
    await page.evalJson(`document.querySelector('.mp-v3-space-row')?.click()`);
    await page.waitFor(`document.querySelectorAll('[data-testid^="mp-exp-session-row-"]').length < ${beforeFoldCount}`);
    await page.evalJson(`document.querySelector('.mp-v3-space-row')?.click()`);
    await page.waitFor(`document.querySelectorAll('[data-testid^="mp-exp-session-row-"]').length === ${beforeFoldCount}`);
    await page.evalJson(`document.querySelector('button[aria-label="按最近分组"]')?.click()`);
    await page.waitFor(`document.querySelectorAll('.mp-v3-space-row').length === 0`);

    // Two-step project locator: open scope panel -> open project directory -> search "special-tavern" -> select proj-14
    await page.evalJson(`document.querySelector('[data-testid="mp-exp-scope-trigger"]')?.click()`);
    await page.waitFor(`!!document.querySelector('[data-testid="mp-exp-scope-open-projects"]')`);
    const scopeDirLabel = (await page.evalJson(`document.querySelector('[data-testid="mp-exp-scope-open-projects"]')?.textContent?.trim() || ""`)) as string;
    const dirCountMatch = scopeDirLabel.match(/(\d+)\s*个项目/);
    assert.ok(dirCountMatch && Number(dirCountMatch[1]) >= 23, `Project directory entry must reflect >=23 projects, got: ${scopeDirLabel}`);
    await page.evalJson(`document.querySelector('[data-testid="mp-exp-scope-open-projects"]')?.click()`);
    await page.waitFor(`!!document.querySelector('[data-testid="mobile-project-picker-search"]')`);
    await typeProjectSearch("special-tavern");
    await page.waitFor(`document.querySelectorAll('[data-testid^="mobile-project-picker-item-"]').length === 1`);
    await page.evalJson(`document.querySelector('[data-testid="mobile-project-picker-item-proj-14"]')?.click()`);
    await page.waitFor(`!!document.querySelector('[data-testid="mp-exp-active-project-bar"]')`);

    const proj14View = (await page.evalJson(`(() => {
      const bar = document.querySelector('[data-testid="mp-exp-active-project-bar"]')?.textContent?.trim() || "";
      const rows = [...document.querySelectorAll('[data-testid^="mp-exp-session-row-"]')].map((r) => r.textContent || "");
      const scrollText = document.querySelector('[data-testid="mp-exp-sessions-scroll"]')?.textContent || "";
      return {
        bar,
        count: rows.length,
        joined: rows.join("\\n"),
        hasEmptyNeedsYou: scrollText.includes("需要你 ·"),
      };
    })()`)) as { bar: string; count: number; joined: string; hasEmptyNeedsYou: boolean };
    assert.match(proj14View.bar, /proj-14/);
    assert.match(proj14View.bar, /\(3\)/);
    assert.equal(proj14View.count, 3);
    assert.match(proj14View.joined, /酒馆/);
    assert.match(proj14View.joined, /已输出最终样式补丁/);
    assert.match(proj14View.joined, /3/);
    assert.equal(proj14View.hasEmptyNeedsYou, false, "Project with 0 blocked sessions must NOT render empty 需要你 header");

    // Clear project filter in 1 tap and verify full 15 completed sessions return
    await page.evalJson(`document.querySelector('[data-testid="mp-exp-clear-project-btn"]')?.click()`);
    await page.waitFor(`!document.querySelector('[data-testid="mp-exp-active-project-bar"]')`);
    await page.waitFor(`(document.querySelector('[data-testid="mp-exp-done-section"]')?.textContent || "").includes("已完成 · 15")`);

    // --- 2) 320x680 Light Compact Viewport ---
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 320,
      height: 680,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await navigateAndWait(
      `${baseUrl}?theme=light`,
      '!!window.__t081Ready && !!document.querySelector(\'[data-testid="mp-exp-done-section"]\')',
    );

    const compactCheck = (await page.evalJson(`(() => {
      const vw = window.innerWidth;
      const doneSec = document.querySelector('[data-testid="mp-exp-done-section"]');
      const doneText = doneSec?.textContent || "";
      return {
        overflowX: document.documentElement.scrollWidth > vw,
        hasDoneHeader: doneText.includes("已完成 · 15"),
        hasTavernTab: doneText.includes("酒馆"),
      };
    })()`)) as { overflowX: boolean; hasDoneHeader: boolean; hasTavernTab: boolean };
    assert.equal(compactCheck.overflowX, false, "Zero horizontal overflow at 320x680");
    assert.equal(compactCheck.hasDoneHeader, true);
    assert.equal(compactCheck.hasTavernTab, true);

    await openProjectPicker();
    await page.waitFor(`!!document.querySelector('[data-testid="mobile-project-picker-item-proj-14"]')`);
    await page.evalJson(`document.querySelector('[data-testid="mobile-project-picker-item-proj-14"]')?.click()`);
    await page.waitFor(`!!document.querySelector('[data-testid="mp-exp-active-project-bar"]')`);
    const expProjBar = (await page.evalJson(`document.querySelector('[data-testid="mp-exp-active-project-bar"]')?.textContent || ""`)) as string;
    assert.match(expProjBar, /proj-14/);
    const expProjHasEmptyNeedsYou = (await page.evalJson(`(document.querySelector('[data-testid="mp-exp-sessions-scroll"]')?.textContent || "").includes("需要你 ·")`)) as boolean;
    assert.equal(expProjHasEmptyNeedsYou, false, "Project with 0 blocked sessions must NOT render empty 需要你 header");
    await page.evalJson(`document.querySelector('[data-testid="mp-exp-clear-project-btn"]')?.click()`);
    await page.waitFor(`!document.querySelector('[data-testid="mp-exp-active-project-bar"]')`);

    // --- 3) Cross-device same-name VOD开发 disambiguation + reload persistence + server isolation ---
    const serverVodA = "https://vod-a.pocket.example.com";
    const serverVodB = "https://vod-b.pocket.example.com";
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await navigateAndWait(
      `${baseUrl}?theme=dark&vod=1&server=${encodeURIComponent(serverVodA)}`,
      '!!window.__t081Ready && !!document.querySelector(\'[data-testid="mp-exp-scope-trigger"]\')',
    );

    // Open project picker -> search "VOD开发" -> verify 2 disambiguated device rows (公司Mac & 家里Mac)
    await openProjectPicker();
    await typeProjectSearch("VOD开发");
    await page.waitFor(`document.querySelectorAll('[data-testid^="mobile-project-picker-item-"]').length === 2`);
    const vodModalCheck = (await page.evalJson(`({
      hasOffice: !!document.querySelector('[data-testid="mobile-project-picker-item-office-VOD开发"]'),
      hasHome: !!document.querySelector('[data-testid="mobile-project-picker-item-home-VOD开发"]'),
      officeTag: document.querySelector('[data-testid="mobile-project-picker-host-office-VOD开发"]')?.textContent?.trim(),
      homeTag: document.querySelector('[data-testid="mobile-project-picker-host-home-VOD开发"]')?.textContent?.trim(),
    })`)) as { hasOffice: boolean; hasHome: boolean; officeTag?: string; homeTag?: string };
    assert.deepEqual(vodModalCheck, {
      hasOffice: true,
      hasHome: true,
      officeTag: "公司Mac",
      homeTag: "家里Mac",
    });

    // Pick 公司Mac · VOD开发 -> scope title & active bar show "VOD开发 · 公司Mac", list excludes 家里Mac
    await page.evalJson(`document.querySelector('[data-testid="mobile-project-picker-item-office-VOD开发"]')?.click()`);
    await page.waitFor(`!!document.querySelector('[data-testid="mp-exp-active-project-bar"]')`);
    const officeFiltered = (await page.evalJson(`(() => {
      const rows = [...document.querySelectorAll('[data-testid^="mp-exp-session-row-"]')].map((r) => r.textContent || "");
      return {
        scopeTitle: document.querySelector('[data-testid="mp-exp-scope-trigger"]')?.textContent?.trim(),
        bar: document.querySelector('[data-testid="mp-exp-active-project-bar"]')?.textContent?.trim(),
        doneHeader: document.querySelector('[data-testid="mp-exp-done-section"] .mp-v3-sec-head')?.textContent?.trim(),
        count: rows.length,
        hasOffice: rows.some((t) => t.includes("公司端流媒体发布")),
        hasOfficeDraft: rows.some((t) => t.includes("公司端草稿会话")),
        hasHome: rows.some((t) => t.includes("家里端播放器调试")),
      };
    })()`)) as {
      scopeTitle?: string;
      bar?: string;
      doneHeader?: string;
      count: number;
      hasOffice: boolean;
      hasOfficeDraft: boolean;
      hasHome: boolean;
    };
    assert.ok(officeFiltered.scopeTitle?.includes("VOD开发 · 公司Mac"), `Expected disambiguated scope title, got: ${officeFiltered.scopeTitle}`);
    assert.ok(officeFiltered.bar?.includes("VOD开发 · 公司Mac") && officeFiltered.bar.includes("(2)"), `Expected disambiguated project bar with count (2), got: ${officeFiltered.bar}`);
    assert.equal(officeFiltered.doneHeader, "已完成 · 1");
    assert.equal(officeFiltered.count, 2);
    assert.equal(officeFiltered.hasOffice, true);
    assert.equal(officeFiltered.hasOfficeDraft, true);
    assert.equal(officeFiltered.hasHome, false, "Must NEVER mix 家里Mac VOD开发 into 公司Mac VOD开发");

    // RELOAD the same server page -> persisted 公司Mac · VOD开发 locator state restores cleanly
    await navigateAndWait(
      `${baseUrl}?theme=dark&vod=1&server=${encodeURIComponent(serverVodA)}`,
      '!!window.__t081Ready && !!document.querySelector(\'[data-testid="mp-exp-active-project-bar"]\')',
    );

    const afterReload = (await page.evalJson(`(() => {
      const rows = [...document.querySelectorAll('[data-testid^="mp-exp-session-row-"]')];
      const doneText = document.querySelector('[data-testid="mp-exp-done-section"]')?.textContent || "";
      return {
        bar: document.querySelector('[data-testid="mp-exp-active-project-bar"]')?.textContent?.trim(),
        rowCount: rows.length,
        doneHasOffice: doneText.includes("公司端流媒体发布"),
        hasHome: rows.some((r) => (r.textContent || "").includes("家里端播放器调试")),
      };
    })()`)) as { bar?: string; rowCount: number; doneHasOffice: boolean; hasHome: boolean };
    assert.ok(afterReload.bar?.includes("VOD开发 · 公司Mac") && afterReload.bar.includes("(2)"));
    assert.equal(afterReload.rowCount, 2);
    assert.equal(afterReload.doneHasOffice, true);
    assert.equal(afterReload.hasHome, false);

    // Clicking the restored completed row opens strictly `office/vod-office-done` (zero mis-send to `home/...`)
    await page.evalJson(`document.querySelector('[data-testid="mp-exp-session-row-office/vod-office-done"]')?.click()`);
    await page.waitFor(`window.__openedAgents.length === 1`);
    const opened = (await page.evalJson(`window.__openedAgents`)) as string[];
    assert.deepEqual(opened, ["office/vod-office-done"]);

    // Switching to another Relay server cleanly isolates locator state (no leak of VOD开发)
    await navigateAndWait(
      `${baseUrl}?theme=dark&vod=1&server=${encodeURIComponent(serverVodB)}`,
      '!!window.__t081Ready && !!document.querySelector(\'[data-testid="mp-exp-scope-trigger"]\')',
    );
    const serverBState = (await page.evalJson(`({
      hasActiveBar: !!document.querySelector('[data-testid="mp-exp-active-project-bar"]'),
      scopeTitle: document.querySelector('[data-testid="mp-exp-scope-trigger"]')?.textContent?.trim(),
    })`)) as { hasActiveBar: boolean; scopeTitle?: string };
    assert.equal(serverBState.hasActiveBar, false);
    assert.equal(serverBState.scopeTitle, "全部会话");

    // Stale persisted project auto-cleans back to all projects once non-empty snapshot loads
    const serverVodC = "https://vod-stale.pocket.example.com";
    await page.evalJson(`localStorage.setItem(${JSON.stringify(`herdr-pocket-h5-locator-state:v1:${serverVodC}`)}, JSON.stringify({ spaceFilter: "已删除项目", spaceDeviceId: "office", doneOnly: false, activeOnly: false, groupMode: "space" }))`);
    await navigateAndWait(
      `${baseUrl}?theme=dark&vod=1&server=${encodeURIComponent(serverVodC)}`,
      '!!window.__t081Ready && !!document.querySelector(\'[data-testid="mp-exp-scope-trigger"]\')',
    );
    await page.waitFor(`JSON.parse(localStorage.getItem(${JSON.stringify(`herdr-pocket-h5-locator-state:v1:${serverVodC}`)}) || "{}").spaceFilter === null`);
    const staleCleaned = (await page.evalJson(`({
      hasActiveBar: !!document.querySelector('[data-testid="mp-exp-active-project-bar"]'),
      scopeTitle: document.querySelector('[data-testid="mp-exp-scope-trigger"]')?.textContent?.trim(),
      persisted: JSON.parse(localStorage.getItem(${JSON.stringify(`herdr-pocket-h5-locator-state:v1:${serverVodC}`)}) || "null"),
    })`)) as { hasActiveBar: boolean; scopeTitle?: string; persisted: { spaceFilter: string | null } | null };
    assert.equal(staleCleaned.hasActiveBar, false);
    assert.equal(staleCleaned.scopeTitle, "全部会话");
    assert.equal(staleCleaned.persisted?.spaceFilter, null);

    assert.deepEqual(page.pageErrors, [], `Unexpected page errors: ${page.pageErrors.join("; ")}`);
    assert.deepEqual(page.consoleErrors, [], `Unexpected console errors: ${page.consoleErrors.join("; ")}`);
    } finally {
      await page.close();
      page.proc?.stderr?.destroy();
      page.proc?.unref?.();
    }
  });
});
