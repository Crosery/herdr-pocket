/**
 * Real Headless Chromium (Vite + CDP) UI/UX acceptance test for Collab Bot Space Binding:
 * - Light & Dark themes × Wide (1280×900) & Narrow (420×844) viewports
 * - Create Collab Bot modal (`CollabBotRoster`): search & multi-select spaces across hosts with zero manual path input
 * - Direct Stage header & hero (`CollabBotDirectStage`): linked space capsules render with 0 clipping, 0 occlusion,
 *   0 native `<select>`/`<input type="checkbox">`, 0 console/page errors; clicking capsule fires 1-click space jump
 * - Profile Editor (`CollabBotConfigPanel`): expands「关联空间」, verifies persisted selection, unlinks & links spaces, saves
 */
import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import {
  BOT_DIRECT_ROOM_PATH, PROJECT_BOT_API_PREFIX, PROJECT_BOT_OVERVIEW_PATH,
  botModelToChat, collabBotHeader,
} from "@herdr-pocket/protocol";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { CollabBotRoster } from "/src/components/CollabBotRoster.tsx";
import { CollabBotConfigPanel } from "/src/components/CollabBotConfigPanel.tsx";
import { RoomConversation } from "/src/components/CollabBotDirectStage.tsx";
import { collabClient } from "/src/components/collabBotClient.ts";
import { CollabBotLinkedSpaceChips, matchLiveAgentForLinkedSpace } from "/src/components/CollabBotSpacePicker.tsx";
import { MobileAppShell } from "/src/mobile/MobileAppShell.tsx";
import { loadPersistedMobileLocatorState } from "/src/mobile/mobileSessionFilters.ts";
import { COLLAB_BOT_ENTER_SPACE_EVENT, projectBotStore, requestEnterLinkedSpace } from "/src/lib/projectBotClient.ts";
import { normalizeBotRoomRecord } from "/src/lib/botCollaborationClient.ts";
import { liveStore, settingsStore } from "/src/lib/store.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/assistant-quick-rail.css";
import "/src/styles/collab-bot-stage.css";
import "/src/styles/collab-bot-spaces.css";

const root = createRoot(document.getElementById("test"));
const bots = [];
const profiles = new Map();
window.requests = [];
window.jumpedSpaces = [];
window.consoleErrors = [];
window.pageErrors = [];

const origConsoleError = console.error.bind(console);
console.error = (...args) => {
  window.consoleErrors.push(args.map(String).join(" "));
  origConsoleError(...args);
};
window.addEventListener("error", (ev) => window.pageErrors.push(ev.message || String(ev.error)));
window.addEventListener("unhandledrejection", (ev) => window.pageErrors.push(String(ev.reason)));
window.addEventListener(COLLAB_BOT_ENTER_SPACE_EVENT, (ev) => {
  window.jumpedSpaces.push(ev.detail);
});

window.fetch = async (url, opts = {}) => {
  const path = new URL(url, location.href).pathname;
  const method = (opts.method || "GET").toUpperCase();
  const body = opts.body ? JSON.parse(opts.body) : undefined;
  window.requests.push({ method, path, body });

  if (path === PROJECT_BOT_API_PREFIX && method === "POST") {
    const projectId = "bot-space-" + (bots.length + 1);
    const bot = {
      projectId,
      name: body.name,
      repoPath: body.repoPath,
      roleKind: body.roleKind || "specialist",
      specialty: body.specialty || "",
      avatarId: body.avatarId || "xiaoyang-color",
      linkedSpaces: Array.isArray(body.linkedSpaces) ? body.linkedSpaces : [],
      color: "#E11D48",
      soulSummary: "",
      memorySummary: "",
      secretGrants: [],
      advisorEnabled: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    bots.push({ bot, counts: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 }, totalItems: 0, latestUpdatedAt: bot.updatedAt });
    profiles.set(projectId, { revision: "rev-1", soul: "", memory: "", notes: "", routines: [] });
    return Response.json({ bot }, { status: 201 });
  }
  if (path === PROJECT_BOT_OVERVIEW_PATH && method === "GET") {
    return Response.json({
      generatedAt: Date.now(), llmCalls: 0, activeProjectId: bots[0]?.bot.projectId ?? null,
      totalProjects: bots.length,
      totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
      projects: bots,
    });
  }
  const profMatch = path.match(/^\/v1\/assistant\/bot-rooms\/direct\/([^/]+)\/profile$/);
  if (profMatch) {
    const id = decodeURIComponent(profMatch[1]);
    const entry = bots.find((b) => b.bot.projectId === id);
    if (!entry) return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
    if (method === "GET") {
      return Response.json({
        bot: {
          projectId: id, name: entry.bot.name, avatarId: entry.bot.avatarId,
          specialty: entry.bot.specialty, skills: entry.bot.skills ?? [],
          linkedSpaces: entry.bot.linkedSpaces ?? [],
          ...botModelToChat(entry.bot),
        },
        chatModel: botModelToChat(entry.bot),
        profile: profiles.get(id),
      });
    }
    if (method === "PATCH") {
      const prevProf = profiles.get(id);
      if (body.name) entry.bot.name = body.name;
      if (body.specialty !== undefined) entry.bot.specialty = body.specialty;
      if (Array.isArray(body.linkedSpaces)) entry.bot.linkedSpaces = body.linkedSpaces;
      entry.bot.updatedAt = Date.now();
      const nextProf = { ...prevProf, revision: "rev-" + (Number(prevProf.revision.split("-")[1]) + 1) };
      profiles.set(id, nextProf);
      return Response.json({
        bot: {
          projectId: id, name: entry.bot.name, avatarId: entry.bot.avatarId,
          specialty: entry.bot.specialty, skills: entry.bot.skills ?? [],
          linkedSpaces: entry.bot.linkedSpaces ?? [],
          ...botModelToChat(entry.bot),
        },
        chatModel: botModelToChat(entry.bot),
        profile: nextProf,
      });
    }
  }
  return Response.json({ rooms: [], messages: [], hasMore: false });
};

function Harness() {
  const [mode, setMode] = useState("create");
  const [h5Tab, setH5Tab] = useState("assistant");
  const [h5SelectedAgent, setH5SelectedAgent] = useState(null);
  const [activeBotId, setActiveBotId] = useState(null);
  const [configOpen, setConfigOpen] = useState(false);
  const [hasMessage, setHasMessage] = useState(true);
  const [stageSettings, setStageSettings] = useState(null);

  window.__harness = {
    openCreate: () => { setMode("create"); setConfigOpen(false); },
    openH5Shell: () => { setH5Tab("assistant"); setH5SelectedAgent(null); setMode("h5"); },
    getH5State: () => ({
      tab: window.__h5State?.tab,
      selectedAgent: window.__h5State?.selectedAgent,
      hostFilter: settingsStore.get().hostFilter ?? null,
      locator: loadPersistedMobileLocatorState(settingsStore.get().server),
    }),
    triggerLinkedSpace: (space) => requestEnterLinkedSpace(space, "H5测试助理"),
    setHostFilter: (hostId) => settingsStore.set({ hostFilter: hostId }),
    openStage: (botId, withMessage = true) => {
      const entry = bots.find((b) => b.bot.projectId === botId);
      setActiveBotId(botId);
      setHasMessage(withMessage);
      setStageSettings(collabBotHeader({
        bot: {
          projectId: botId, name: entry.bot.name, avatarId: entry.bot.avatarId,
          specialty: entry.bot.specialty, skills: [], linkedSpaces: entry.bot.linkedSpaces,
        },
        chatModel: botModelToChat({}),
        profile: profiles.get(botId),
      }));
      setMode("stage");
    },
    openProfile: () => setConfigOpen(true),
  };

  if (mode === "create") {
    return h(ToastProvider, null,
      h(CollabBotRoster, {
        create: true,
        close: () => setMode("idle"),
        enter: (id) => {
          const entry = bots.find((b) => b.bot.projectId === id);
          setActiveBotId(id);
          setStageSettings(collabBotHeader({
            bot: {
              projectId: id, name: entry.bot.name, avatarId: entry.bot.avatarId,
              specialty: entry.bot.specialty, skills: [], linkedSpaces: entry.bot.linkedSpaces,
            },
            chatModel: botModelToChat({}),
            profile: profiles.get(id),
          }));
          setMode("stage");
        },
      }),
    );
  }

  if (mode === "stage" && activeBotId && stageSettings) {
    const room = normalizeBotRoomRecord({
      roomId: "room-" + activeBotId,
      kind: "direct",
      directBotId: activeBotId,
      memberBotIds: [activeBotId],
      sequence: hasMessage ? 2 : 0,
      messages: hasMessage
        ? [
            { role: "user", messageId: "u1", text: "汇报空间状态", sequence: 1, createdAt: 1000 },
            { role: "bot", messageId: "b1", botId: activeBotId, text: "已就绪", sequence: 2, createdAt: 1001 },
          ]
        : [],
    });
    return h(ToastProvider, null,
      h("div", { className: "assistant-pane-root", "data-conversation": "direct", style: { width: "100%", height: "100vh", display: "flex", flexDirection: "column" } },
        h("div", { className: "asst-stage-lower", style: { width: "100%", flex: 1, display: "flex", flexDirection: "column", minWidth: 0, containerType: "inline-size", containerName: "asst-stage-lower" } },
          h(RoomConversation, {
            client: collabClient(activeBotId),
            room,
            settings: stageSettings,
            setSettings: (next) => setStageSettings(collabBotHeader(next)),
            topics: [{ roomId: room.roomId, isDefault: true }],
            choose: () => {},
            configure: () => setConfigOpen(true),
            create: () => {},
            home: () => {},
            roster: () => setMode("create"),
            stage: true,
            render: (direct) => h("div", { style: { display: "flex", flexDirection: "column", flex: 1, minWidth: 0 } },
              direct.stagePortrait ? direct.stagePortrait("idle") : null,
              direct.header("idle"),
              direct.startHero ? direct.startHero("idle") : null,
            ),
          }),
        ),
      ),
      configOpen ? h(CollabBotConfigPanel, {
        botId: activeBotId,
        onClose: () => setConfigOpen(false),
        onSaved: (next) => setStageSettings(collabBotHeader(next)),
        onRemoved: () => setConfigOpen(false),
      }) : null,
    );
  }
  if (mode === "h5") {
    window.__h5State = { tab: h5Tab, selectedAgent: h5SelectedAgent };
    return h(ToastProvider, null,
      h(MobileAppShell, {
        tab: h5Tab,
        onTab: (next) => { window.__h5State.tab = next; setH5Tab(next); },
        selectedAgentKey: h5SelectedAgent,
        onSelectAgent: (next) => { window.__h5State.selectedAgent = next; setH5SelectedAgent(next); },
        workbenchAgent: null,
        onOpenWorkbench: () => {},
        onPairPhone: () => {},
        onConnectRelay: () => {},
        banner: null,
        overlays: null,
        fontSize: "14px",
      }),
    );
  }
  return h(ToastProvider, null, h("div", null, "idle"));
}

window.run = () => {
  settingsStore.set({ server: "https://pocket.example.com", deviceId: "viewer-1" });
  liveStore.set({
    link: "online",
    devices: {
      "dev-mac": { id: "dev-mac", name: "设计工作站", kind: "host", online: true, createdAt: 1, lastSeenAt: 10 },
      "dev-linux": { id: "dev-linux", name: "研发服务器", kind: "host", online: true, createdAt: 2, lastSeenAt: 10 },
    },
    spaces: {
      "dev-mac": [
        { id: "sp-web", name: "前端工作区", folder: "/workspace/web", tabs: 2, terminals: 2 },
        { id: "sp-design", name: "设计规范库", folder: "/workspace/design", tabs: 1, terminals: 1 },
      ],
      "dev-linux": [
        { id: "sp-api", name: "网关后端服务", folder: "/workspace/api", tabs: 2, terminals: 3 },
        { id: "sp-ops", name: "发布巡检中心", folder: "/workspace/ops", tabs: 1, terminals: 1 },
      ],
    },
    agents: {
      "dev-mac": [
        { key: "dev-mac/hc:t1", deviceId: "dev-mac", source: "hc", localId: "t1", harness: "claude-code", title: "前端卡片打磨", spaceId: "sp-web", where: "前端工作区 / UI", cwd: "/workspace/web", status: "working", updatedAt: 100 },
      ],
      "dev-linux": [
        { key: "dev-linux/hc:t2", deviceId: "dev-linux", source: "hc", localId: "t2", harness: "codex", title: "网关压测排查", spaceId: "sp-api", where: "网关后端服务 / Core", cwd: "/workspace/api", status: "blocked", updatedAt: 200 },
      ],
    },
  });
  flushSync(() => root.render(h(Harness)));
};

window.checkMatchedAgent = (space) => matchLiveAgentForLinkedSpace(space, liveStore.get().agents)?.key ?? null;
window.setTheme = (theme) => { document.documentElement.dataset.theme = theme; };
window.auditVisibleGeometry = (selector) => {
  const nodes = [...document.querySelectorAll(selector)];
  return nodes.map((el) => {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const hitEl = document.elementFromPoint(cx, cy);
    return {
      text: (el.textContent || "").trim(),
      width: Math.round(r.width),
      height: Math.round(r.height),
      inside: r.left >= 0 && r.right <= window.innerWidth + 0.5 && r.top >= 0 && r.bottom <= window.innerHeight + 0.5,
      hit: Boolean(hitEl && (el === hitEl || el.contains(hitEl))),
    };
  });
};
window.probeEl = async (selector) => {
  const el = document.querySelector(selector);
  if (!el) return null;
  el.scrollIntoView({ block: "center", behavior: "instant" });
  await Promise.allSettled(document.getAnimations().filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a => a.finished));
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const hitEl = document.elementFromPoint(x, y);
  return { x, y, inside: r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight, hit: Boolean(hitEl && (el === hitEl || el.contains(hitEl))) };
};
window.nativeViolations = () => document.querySelectorAll('select, input[type="checkbox"], input[type="radio"]').length;
`;

test("Headless Chromium: create bot with multi-space binding, verify Light/Dark × Wide/Narrow header chips, 1-click jump & profile edit", async (t) => {
  await runRendererProbe(t, {
    entry,
    entries: [
      "src/components/CollabBotRoster.tsx",
      "src/components/CollabBotConfigPanel.tsx",
      "src/components/CollabBotDirectStage.tsx",
      "src/components/CollabBotSpacePicker.tsx",
      "src/mobile/MobileAppShell.tsx",
    ],
  }, async (page) => {
    const clickSel = async (selector: string) => {
      await page.waitFor(`!!document.querySelector(${JSON.stringify(selector)})`);
      const p = await page.evalJson(`probeEl(${JSON.stringify(selector)})`);
      assert.ok(p && p.inside && p.hit, `Expected reachable & unoccluded element: ${selector} -> ${JSON.stringify(p)}`);
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1 });
      }
    };

    const typeSel = async (selector: string, text: string) => {
      await clickSel(selector);
      await page.send("Input.insertText", { text });
    };

    // 1. Wide Light mode: Open Create Collab Bot modal
    await page.setViewport(1280, 900);
    await page.evalJson("run()");
    await page.waitFor('!!document.querySelector(\'[data-testid="collab-create-space-picker"]\')');

    // Zero native OS controls & zero manual path inputs
    assert.equal(await page.evalJson("nativeViolations()"), 0);
    assert.equal(await page.evalJson('document.querySelectorAll(\'input[placeholder*="路径"]\').length'), 0);

    // Search spaces and bind 2 spaces across 2 hosts
    await typeSel('input[aria-label="助理名称"]', "全栈空间助理");
    await typeSel('input[aria-label="专业方向"]', "盯紧前后端发布与阻塞");
    await clickSel('[data-testid="collab-create-space-picker-option-sp-web"]');
    await clickSel('[data-testid="collab-create-space-picker-option-sp-api"]');
    await page.waitFor('document.querySelectorAll(\'[data-testid="collab-create-space-picker-tag"]\').length === 2');

    // Test 1-click unlink and re-link
    await clickSel('[data-testid="collab-create-space-picker-remove-sp-api"]');
    await page.waitFor('document.querySelectorAll(\'[data-testid="collab-create-space-picker-tag"]\').length === 1');
    await clickSel('[data-testid="collab-create-space-picker-option-sp-api"]');
    await page.waitFor('document.querySelectorAll(\'[data-testid="collab-create-space-picker-tag"]\').length === 2');

    // Submit creation -> transitions directly into direct stage
    await clickSel('.cb-actions button:last-child');
    await page.waitFor('!!document.querySelector(\'[data-testid="collab-unified-stage-head"]\')');

    // Verify POST payload carried both linked spaces
    const createdPost = await page.evalJson('requests.find(r => r.method === "POST" && r.path.endsWith("/project-bots"))');
    assert.equal(createdPost.body.name, "全栈空间助理");
    assert.deepEqual(
      createdPost.body.linkedSpaces.map((s: { spaceId?: string }) => s.spaceId),
      ["sp-web", "sp-api"],
    );

    // 2. Audit Light + Dark × Wide (1280×900) + Narrow (420×844): 0 clipping & 0 occlusion on linked space chips + header buttons
    for (const [theme, w, h] of [
      ["light", 1280, 900],
      ["dark", 1280, 900],
      ["light", 420, 844],
      ["dark", 420, 844],
    ] as const) {
      await page.setViewport(w, h);
      await page.evalJson(`setTheme(${JSON.stringify(theme)})`);
      await page.waitFor('document.querySelectorAll(\'[data-testid="collab-linked-space-chip"]\').length === 2');
      const chips = await page.evalJson('auditVisibleGeometry(\'[data-testid="collab-linked-space-chip"]\')');
      assert.equal(chips.length, 2, `${theme} ${w}x${h}: expected 2 chips`);
      for (const chip of chips) {
        assert.ok(chip.width >= 48, `${theme} ${w}x${h}: chip collapsed: ${JSON.stringify(chip)}`);
        assert.ok(chip.inside, `${theme} ${w}x${h}: chip clipped: ${JSON.stringify(chip)}`);
        assert.ok(chip.hit, `${theme} ${w}x${h}: chip occluded: ${JSON.stringify(chip)}`);
      }
      const headerBtns = await page.evalJson('auditVisibleGeometry(\'.cb-header button\')');
      for (const btn of headerBtns) {
        assert.ok(btn.inside, `${theme} ${w}x${h}: header btn clipped: ${JSON.stringify(btn)}`);
        assert.ok(btn.hit, `${theme} ${w}x${h}: header btn occluded: ${JSON.stringify(btn)}`);
      }
      assert.equal(await page.evalJson("nativeViolations()"), 0);
    }

    // 3. Click linked space capsule -> fires 1-click space jump event & matches active agent in that space
    await page.setViewport(1280, 900);
    await page.evalJson('setTheme("light")');
    await clickSel('[data-testid="collab-linked-space-chip"][data-space-id="sp-api"]');
    await page.waitFor("jumpedSpaces.length === 1");
    const jumped = await page.evalJson("jumpedSpaces[0]");
    assert.equal(jumped.space.spaceId, "sp-api");
    assert.equal(jumped.space.spaceName, "网关后端服务");
    assert.equal(await page.evalJson("checkMatchedAgent(jumpedSpaces[0].space)"), "dev-linux/hc:t2");

    // 4. Open Profile Editor (`CollabBotConfigPanel`), edit linked spaces & save
    await clickSel('button[aria-label="编辑能力档案"]');
    await page.waitFor('!!document.querySelector(\'[data-testid="collab-profile-space-picker"]\')');

    // Unlink sp-web and link sp-ops
    await clickSel('[data-testid="collab-profile-space-picker-option-sp-web"]');
    await clickSel('[data-testid="collab-profile-space-picker-option-sp-ops"]');
    await clickSel('.cb-editor .cb-actions button:last-child');
    await page.waitFor('!document.querySelector(\'[data-testid="collab-profile"]\')');

    // Verify PATCH profile persisted updated linkedSpaces & header chips updated immediately
    const patchReq = await page.evalJson('requests.find(r => r.method === "PATCH" && r.path.endsWith("/profile"))');
    assert.deepEqual(
      patchReq.body.linkedSpaces.map((s: { spaceId?: string }) => s.spaceId),
      ["sp-api", "sp-ops"],
    );
    await page.waitFor('!!document.querySelector(\'[data-testid="collab-linked-space-chip"][data-space-id="sp-ops"]\')');
    assert.equal(await page.evalJson('document.querySelectorAll(\'[data-testid="collab-linked-space-chip"][data-space-id="sp-web"]\').length'), 0);

    // 5. H5 / HarmonyOS narrow shell (`MobileAppShell`): clicking/dispatching linked space event navigates & aligns hostFilter
    await page.setViewport(420, 844);
    await page.evalJson('window.__harness.setHostFilter("dev-mac")');
    await page.evalJson("window.__harness.openH5Shell()");
    await page.waitFor('!!document.querySelector(".mp-shell")');
    // 5a. Cross-host space WITH active agent -> realigns hostFilter to dev-linux & opens live agent on agents tab
    await page.evalJson('window.__harness.triggerLinkedSpace({ deviceId: "dev-linux", spaceId: "sp-api", spaceName: "网关后端服务", cwd: "/workspace/api" })');
    await page.waitFor('window.__harness.getH5State().selectedAgent === "dev-linux/hc:t2"');
    const h5Hit = await page.evalJson("window.__harness.getH5State()");
    assert.equal(h5Hit.tab, "agents");
    assert.equal(h5Hit.hostFilter, "dev-linux");
    assert.equal(h5Hit.locator.spaceFilter, "网关后端服务");
    assert.equal(h5Hit.locator.spaceDeviceId, "dev-linux");

    // 5b. Cross-host space WITHOUT active agent -> realigns hostFilter, switches to agents tab, clears selectedAgent & shows toast
    await page.evalJson('window.__harness.triggerLinkedSpace({ deviceId: "dev-mac", spaceId: "sp-design", spaceName: "设计规范库", cwd: "/workspace/design" })');
    await page.waitFor('window.__harness.getH5State().hostFilter === "dev-mac" && window.__harness.getH5State().selectedAgent === null');
    const h5Fallback = await page.evalJson("window.__harness.getH5State()");
    assert.equal(h5Fallback.tab, "agents");
    assert.equal(h5Fallback.selectedAgent, null);
    assert.equal(h5Fallback.hostFilter, "dev-mac");
    assert.match(await page.evalJson("document.body.innerText"), /已切换到空间「设计规范库」/);

    // 6. Verify zero console errors and zero uncaught page errors throughout the entire flow
    assert.deepEqual(await page.evalJson("consoleErrors"), []);
    assert.deepEqual(await page.evalJson("pageErrors"), []);
  });
});
