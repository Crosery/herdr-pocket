/**
 * Full-Coverage Real Headless Chromium Pixel-Level Visual Audit Gate for Companion Phone OS.
 *
 * Permanently guards against every defect class seen in real-device inspection:
 * - Traverses ALL 5 Tabs (消息 / 伙伴 / 动态 / 记忆 / 设置) + Thread Detail + Partner Profile/Add/Team
 *   + ALL Secondary Subpages (回复方式 [ACP + API] / 服务商与模型 / 服务商详情 / 添加服务商 / 名字与语音 / 快速引导 / 来源与外部渠道 / 手机外观装扮)
 *   across BOTH Light & Dark themes.
 * - Executes 5 strict pixel-level DOM assertions on EVERY single page:
 *   1. Internal anti-vertical-squash: visible buttons/cards/titles/inputs satisfy `scrollHeight <= clientHeight + 2`.
 *   2. Anti-horizontal-overflow: active scroll container satisfies `scrollWidth <= clientWidth + 1`.
 *   3. Phone screen bounds & chrome non-overlap: visible content controls stay inside `.ap-screen`
 *      and strictly between `.ap-os-statusbar` bottom and `.ap-os-dock` top (when visible).
 *   4. `elementFromPoint` zero occlusion on every visible interactive control.
 *   5. Short name / title anti-over-truncation (`.ap-head-title` "小羊", hero profile name, page titles
 *      render complete without truncation) + 0 console/page errors + 0 Emoji + 0 native OS selects/checkboxes.
 * - Exports crisp 2x screenshots of EVERY page (Light & Dark) to `/tmp/b33-phone-audit/` for human & QA review.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const AUDIT_SCREENSHOT_DIR = process.env.B33_PHONE_AUDIT_DIR || "/tmp/b33-phone-audit";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { PureAssistantStage } from "/src/components/PureAssistantStage.tsx";
import { settingsStore, liveStore } from "/src/lib/store.ts";
import { assistantConfigStore, assistantMemoryStore, assistantStore, updateAssistantSettings } from "/src/lib/assistant.ts";
import { assistantSourcesStore } from "/src/lib/assistantSourcesStore.ts";
import { taskBoardStore } from "/src/lib/taskBoardStore.ts";
import { skipAssistantStageGuide } from "/src/lib/assistantStageGuide.ts";
import { phoneMemoStore } from "/src/lib/phoneMemoStore.ts";
import { applyAssistantPhonePreviewSeed, setAssistantPhoneOpen } from "/src/lib/assistantPhoneState.ts";
import { openPhone, resetPhoneNavigation } from "/src/lib/phoneNavigation.ts";
import { ensureTeaHouseStarted, teaHouseStore } from "/src/lib/teaHouse.ts";
import { unifiedMemoryStore } from "/src/lib/unifiedMemoryClient.ts";
import { mockApi, DEMO_URL } from "/src/lib/mock.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/models.css";
import "/src/styles/assistant-call.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/assistant-memory-studio.css";
import "/src/styles/phone-settings-os.css";
import "/src/styles/phone-os-hardware.css";
import "/src/styles/phone-memory-os.css";
import "/src/styles/phone-feed-cards.css";
import "/src/styles/phone-contacts.css";
import "/src/styles/phone-sources.css";
import "/src/styles/phone-skin-gallery.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-phone.css";
import "/src/styles/radio-pages.css";
import "/src/styles/radio-command.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/radio-hud.css";

const root = createRoot(document.getElementById("test"));
let mountSeq = 0;

window.seedFullAuditStage = async (theme) => {
  mountSeq += 1;
  localStorage.clear();
  resetPhoneNavigation();
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.calm = "";

  const now = Date.now();
  settingsStore.set({ server: DEMO_URL, deviceId: "viewer-b33", theme, notifications: true });
  skipAssistantStageGuide();
  await updateAssistantSettings({ teaHouseEnabled: true }).catch(() => null);
  await ensureTeaHouseStarted().catch(() => null);

  assistantConfigStore.set({
    loaded: true,
    loading: false,
    prompts: mockApi.prompts(),
    config: {
      ...mockApi.configView(),
      rev: 9,
      name: "小羊",
      executionMode: "acp",
      acp: {
        harness: "claude",
        model: "claude-sonnet-4-6",
        effort: "high",
        fallbackToModel: true,
        permissionMode: "auto",
        fallbacks: [{ harness: "codex", model: "gpt-5.4" }],
      },
      providers: [
        {
          id: "primary-gw",
          label: "主力网关",
          protocol: "anthropic",
          baseUrl: "https://pocket.example.com/api",
          key: { set: true, hint: "9876", from: "server" },
          from: "server",
        },
        {
          id: "fast-backup",
          label: "极速备用",
          protocol: "openai",
          baseUrl: "https://backup.example.com/api",
          key: { set: true, hint: "4321", from: "server" },
          from: "server",
        },
      ],
      models: [
        { provider: "primary-gw", model: "claude-sonnet-4-6" },
        { provider: "fast-backup", model: "gpt-5.4-mini" },
      ],
      voice: {
        provider: "openai-realtime",
        url: "wss://pocket.example.com/realtime",
        model: "gpt-realtime",
        voice: "marin",
        key: { set: true, hint: "1234", from: "server" },
        from: "server",
      },
    },
  });

  liveStore.set({
    link: "online",
    hasSnapshot: true,
    devices: {
      "host-1": { id: "host-1", name: "Studio Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: now },
      "host-2": { id: "host-2", name: "Linux Build Box", kind: "host", online: true, createdAt: 1, lastSeenAt: now },
      "viewer-b33": { id: "viewer-b33", name: "Desktop", kind: "viewer", online: true, createdAt: 1, lastSeenAt: now },
    },
    agents: {
      "host-1": [
        {
          key: "host-1/herdr:a1",
          deviceId: "host-1",
          source: "herdr",
          localId: "a1",
          name: "伴侣手机 OS 视觉重构",
          harness: "claude",
          status: "working",
          subagentsWorking: 1,
          where: "桌面端重构",
          updatedAt: now - 25_000,
          statusSince: now - 25_000,
        },
      ],
      "host-2": [],
    },
  });

  assistantStore.set({
    loaded: true,
    ready: true,
    busy: false,
    settings: { teaHouseEnabled: true, plugins: {} },
    items: [
      {
        id: "it-done-1",
        ts: now - 45_000,
        role: "notice",
        text: "全部端到端回归检查已通过并生成报告",
        notice: {
          id: "n-done-1",
          ts: now - 45_000,
          kind: "done",
          verdict: "ok",
          title: "夜间构建验收完成",
          body: "桌面端与移动端核心检查项已全部通过，可以准备发布。",
        },
      },
      {
        id: "it-rem-2",
        ts: now - 240_000,
        role: "notice",
        text: "下午三点设计评审已同步到日历",
        notice: {
          id: "n-rem-2",
          ts: now - 240_000,
          kind: "reminder",
          taskId: "task-review",
          verdict: "ok",
          title: "日历提醒 · 设计评审",
          body: "请提前准备明暗双主题实机验收截图。",
        },
      },
    ],
  });

  assistantSourcesStore.set({
    sources: [
      { id: "src-1", name: "产品更新速递", kind: "rss", linkedFeedId: "feed-1", enabled: true },
    ],
    pocketInternalEnabled: true,
  });

  taskBoardStore.resetForTest({
    tasks: [],
    feeds: [
      {
        id: "feed-1",
        name: "产品更新速递",
        kind: "rss",
        enabled: true,
        items: [
          {
            id: "f-item-1",
            feedId: "feed-1",
            title: "原生移动设计系统更新要点",
            summary: "单列分组卡片、顶部安全区与明暗主题对比度细化清单。",
            publishedAt: now - 90_000,
          },
        ],
      },
    ],
  });

  teaHouseStore.set((prev) => ({
    ...prev,
    ready: true,
    vaultLocked: false,
    isDemoMode: true,
    error: null,
    identity: {
      identityId: "self-1",
      displayName: "小羊",
      avatarId: "xiaoyang-color",
      statusText: "随时在线协助",
      specialties: ["设计审校", "日程协同"],
    },
    peers: [
      {
        peerIdentityId: "peer-1",
        displayName: "林晓禾",
        avatarId: "mia-color",
        statusText: "正在整理发布清单",
        bio: "负责产品体验走查与多端交付协同。",
        specialties: ["交互设计", "视觉走查"],
        pinned: true,
      },
      {
        peerIdentityId: "peer-2",
        displayName: "陈知远",
        avatarId: "kiki-color",
        statusText: "代码评审中",
        specialties: ["架构评审"],
        pinned: false,
      },
    ],
    rooms: [
      {
        id: "room-dm-1",
        kind: "dm",
        title: "林晓禾",
        updatedAt: now - 120_000,
        members: [
          { identityId: "self-1", displayName: "小羊", avatarId: "xiaoyang-color", leftAt: null },
          { identityId: "peer-1", displayName: "林晓禾", avatarId: "mia-color", leftAt: null },
        ],
      },
      {
        id: "room-grp-1",
        kind: "group",
        title: "版本发布协同群",
        updatedAt: now - 60_000,
        members: [
          { identityId: "self-1", displayName: "小羊", avatarId: "xiaoyang-color", leftAt: null },
          { identityId: "peer-1", displayName: "林晓禾", avatarId: "mia-color", leftAt: null },
          { identityId: "peer-2", displayName: "陈知远", avatarId: "kiki-color", leftAt: null },
        ],
      },
    ],
    messagesByRoom: {
      "room-dm-1": [
        {
          msgId: "tm-1",
          senderIdentityId: "peer-1",
          senderDisplayName: "林晓禾",
          senderAvatarId: "mia-color",
          text: "伴侣手机的新版设置页已经看过了，非常清爽。",
          createdAt: now - 120_000,
          verified: true,
        },
      ],
      "room-grp-1": [
        {
          msgId: "tm-2",
          senderIdentityId: "peer-2",
          senderDisplayName: "陈知远",
          senderAvatarId: "kiki-color",
          text: "下午四点一起过一遍全量真机截图。",
          createdAt: now - 60_000,
          verified: true,
        },
      ],
    },
    unreadByRoom: { "room-grp-1": 1 },
  }));

  unifiedMemoryStore.set({
    scopeKey: "",
    serverBacked: false,
    items: [],
    searchQuery: "",
    searchHits: null,
    searchQueryMs: null,
    searching: false,
    loading: false,
    revision: 0,
    error: null,
  });

  phoneMemoStore.set((prev) => ({
    ...prev,
    loaded: true,
    loading: false,
    error: null,
    memos: [
      {
        id: "memo-b33-1",
        assistantId: "main",
        content: "发布前视觉走查清单\n- [x] 检查顶部状态栏与灵动岛\n- [ ] 核对明暗双主题二级页",
        title: "发布前视觉走查清单",
        pinned: false,
        aiReferenceEnabled: true,
        aiScope: "assistant",
        version: 1,
        previousVersions: [],
        createdAt: now - 300_000,
        updatedAt: now - 60_000,
        deletedAt: null,
      },
    ],
  }));

  assistantMemoryStore.set((prev) => ({
    ...prev,
    loaded: true,
    loading: false,
    nodes: [
      {
        id: "mem-b33-core",
        fact: "结论先行，直接附关键验证数据，保持界面克制清爽。",
        summary: "沟通与视觉偏好",
        category: "偏好",
        tags: ["偏好"],
        temporalKind: "stable_preference",
        authority: "owner",
        validity: "current",
        confidence: 0.96,
        sourceCount: 3,
        attention: 0.92,
        tier: "hot",
        pinned: true,
        version: 1,
        createdAt: now - 86_400_000,
        updatedAt: now - 3_600_000,
        lastRecalledAt: now - 1_800_000,
        recallCount: 6,
        usefulCount: 5,
      },
      {
        id: "mem-b33-proj",
        fact: "伴侣手机所有表单统一采用单列分组卡片与底部操作条。",
        summary: "伴侣手机设计准则",
        category: "项目",
        tags: ["项目"],
        temporalKind: "understanding",
        authority: "assistant",
        validity: "current",
        confidence: 0.9,
        sourceCount: 2,
        attention: 0.78,
        tier: "warm",
        pinned: false,
        version: 1,
        createdAt: now - 43_200_000,
        updatedAt: now - 7_200_000,
        lastRecalledAt: now - 3_600_000,
        recallCount: 3,
        usefulCount: 3,
      },
    ],
  }));

  applyAssistantPhonePreviewSeed({
    open: true,
    onlineCount: 3,
    assistants: [
      { id: "main", name: "小羊", roleLabel: "主助理", connectedChannels: ["wechat", "feishu", "qq"] },
      { id: "design", name: "设计助手", roleLabel: "协作助理", connectedChannels: ["feishu"] },
    ],
    accounts: [
      {
        assistantId: "main",
        id: "acc-wechat",
        channel: "wechat",
        channelLabel: "微信",
        displayName: "产品设计组",
        liveState: "connected",
        enabled: true,
        unreadCount: 2,
        pendingCount: 0,
      },
      {
        assistantId: "main",
        id: "acc-feishu",
        channel: "feishu",
        channelLabel: "飞书",
        displayName: "研发协同群",
        liveState: "connected",
        enabled: true,
        unreadCount: 0,
        pendingCount: 0,
      },
      {
        assistantId: "main",
        id: "acc-qq",
        channel: "qq",
        channelLabel: "QQ",
        displayName: "内测反馈群",
        liveState: "connected",
        enabled: true,
        unreadCount: 1,
        pendingCount: 0,
      },
    ],
    threads: [
      {
        id: "thr-design",
        assistantId: "main",
        bindingId: "acc-wechat",
        channel: "wechat",
        channelLabel: "微信",
        chatType: "group",
        title: "产品设计走查组",
        timeLabel: "08:12",
        unreadCount: 2,
        takenOver: false,
        status: "replied",
        senderSummary: "林晓禾",
        snippet: "新版伴侣手机设置页看起来非常清爽！",
        messages: [
          { id: "m1", senderKind: "external", senderName: "林晓禾", text: "伴侣手机的新版卡片间距和灵动岛都确认好了吗？", timeLabel: "08:10" },
          { id: "m2", senderKind: "assistant", senderName: "小羊", text: "全部 5 个栏目和二级页面都按原生单列分组重做了，明暗双主题已自检通过。", timeLabel: "08:12", deliveryState: "sent" },
        ],
      },
      {
        id: "thr-feishu",
        assistantId: "main",
        bindingId: "acc-feishu",
        channel: "feishu",
        channelLabel: "飞书",
        chatType: "dm",
        title: "陈知远",
        timeLabel: "08:05",
        unreadCount: 0,
        takenOver: false,
        status: "replied",
        senderSummary: "小羊",
        snippet: "好的，回归测试脚本已经补齐。",
        messages: [
          { id: "m3", senderKind: "external", senderName: "陈知远", text: "像素级防压扁断言加上了吗？", timeLabel: "08:04" },
          { id: "m4", senderKind: "assistant", senderName: "小羊", text: "好的，回归测试脚本已经补齐。", timeLabel: "08:05", deliveryState: "sent" },
        ],
      },
    ],
  });

  setAssistantPhoneOpen(true);
  openPhone("messages", "main");

  flushSync(() =>
    root.render(
      h(
        Provider,
        null,
        h(
          ToastProvider,
          null,
          h(
            "div",
            { className: "v3", style: { height: "100vh" } },
            h(
              "div",
              { className: "v3-work" },
              h("div", { className: "v3-stage-surface is-assistant-enter" }, h(PureAssistantStage, { key: mountSeq })),
            ),
          ),
        ),
      ),
    ),
  );
};

window.run = () => window.seedFullAuditStage("light");
`;

test("B33 Companion Phone OS Full 5-Tab & All Secondary Subpages Pixel Visual Audit (Light + Dark)", async (t) => {
  mkdirSync(AUDIT_SCREENSHOT_DIR, { recursive: true });

  await runRendererProbe(t, { entry, entries: ["src/components/PureAssistantStage.tsx"] }, async (page) => {
    const sel = (id: string) => `[data-testid="${id}"]`;
    const settle = async () => {
      await page.evalJson(`(async () => {
        await document.fonts.ready;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        await Promise.allSettled(document.getAnimations().filter(a => a.effect?.getTiming().iterations === 1).map(a => a.finished));
      })()`);
    };
    const wait = async (id: string) => {
      await page.waitFor(`(document.querySelector(${JSON.stringify(sel(id))})?.getBoundingClientRect()?.width ?? 0) > 0`);
      await settle();
    };
    const clickTestId = async (id: string) => {
      await wait(id);
      const hit = await page.evalJson(`(async () => {
        await document.fonts.ready;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const el = document.querySelector(${JSON.stringify(sel(id))});
        if (!el) return { ok: false, reason: "missing" };
        el.scrollIntoView({ block: "nearest", behavior: "instant" });
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const topEl = document.elementFromPoint(x, y);
        const hits = Boolean(topEl && (el === topEl || el.contains(topEl)));
        const inside = r.left >= -0.5 && r.top >= -0.5 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5;
        return { ok: inside && hits, inside, hits, x, y, topTag: topEl?.tagName, topClass: topEl?.className, topTestId: topEl?.getAttribute?.("data-testid") };
      })()`);
      assert.equal(hit.ok, true, `Click target ${id} must be inside viewport and hit by elementFromPoint: ${JSON.stringify(hit)}`);
      for (const type of ["mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", { type, x: hit.x, y: hit.y, button: "left", clickCount: 1 });
      }
      await settle();
    };

    const auditAndCapture = async (theme: string, pageSlug: string, opts: { expectShortTitle?: string } = {}) => {
      await settle();
      const report = await page.evalJson(`(() => {
        const shell = document.querySelector('[data-testid="assistant-phone-shell"]');
        const screen = shell?.querySelector('.ap-screen');
        const statusBar = screen?.querySelector('[data-testid="assistant-phone-statusbar"]');
        const dock = screen?.querySelector('[data-testid="assistant-phone-dock-nav"]');
        if (!shell || !screen || !statusBar) return { ok: false, reason: "missing-phone-chrome" };

        const sr = screen.getBoundingClientRect();
        const sbr = statusBar.getBoundingClientRect();
        const dr = dock ? dock.getBoundingClientRect() : null;
        const contentTop = sbr.bottom - 1;
        const contentBottom = dr ? dr.top + 1 : sr.bottom + 1;

        const isVisible = (el) => {
          const r = el.getBoundingClientRect();
          if (r.width <= 0.5 || r.height <= 0.5) return false;
          const cs = getComputedStyle(el);
          return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity) > 0;
        };

        // 1. Check horizontal overflow across all vertical scroll containers inside .ap-screen
        const scrollContainers = [...screen.querySelectorAll('.pso-scroll, .pso-sub-scroll, .pmo-scroll, .pfc-scroll, .ap-page-scroll, .ap-list-pane, .ap-messages, .psg-studio.is-compact')]
          .filter(isVisible);
        const overflowXViolations = [];
        for (const sc of scrollContainers) {
          const diff = sc.scrollWidth - sc.clientWidth;
          if (diff > 1.5) {
            overflowXViolations.push({ cls: sc.className, scrollWidth: sc.scrollWidth, clientWidth: sc.clientWidth, diff });
          }
        }

        // 2. Check internal vertical squashing on every visible button, card, heading, input inside .ap-screen
        const squashViolations = [];
        const candidates = [...screen.querySelectorAll('button, input, textarea, h2, h3, .pso-card, .pso-profile-card, .pmo-card, .pfc-card, .ap-line, .pso-nav-row, .pso-switch-row, .pso-split-row')];
        for (const el of candidates) {
          if (!isVisible(el)) continue;
          const r = el.getBoundingClientRect();
          // Skip elements scrolled outside the visible screen window
          if (r.bottom <= sr.top + 1 || r.top >= sr.bottom - 1) continue;
          // Skip scrollable multi-line containers or textarea with internal scroll
          const cs = getComputedStyle(el);
          if (el.tagName === "TEXTAREA" || cs.overflowY === "auto" || cs.overflowY === "scroll") continue;
          if (el.classList.contains("pso-plugins-card") || el.classList.contains("pso-list-card")) continue;
          const vDiff = el.scrollHeight - el.clientHeight;
          if (vDiff > 2) {
            squashViolations.push({
              tag: el.tagName,
              testId: el.getAttribute("data-testid"),
              cls: el.className,
              text: (el.textContent || "").trim().slice(0, 32),
              scrollH: el.scrollHeight,
              clientH: el.clientHeight,
              diff: vDiff,
            });
          }
        }

        // 3 & 4. Bounds & elementFromPoint occlusion check on visible interactive controls fully inside scroll viewport
        const boundsViolations = [];
        const occlusionViolations = [];
        const interactives = [...screen.querySelectorAll('button:not(:disabled), input:not([type="hidden"]), [role="switch"], [role="combobox"]')];
        for (const el of interactives) {
          if (!isVisible(el)) continue;
          const r = el.getBoundingClientRect();
          const inStatusOrDock = Boolean(el.closest('[data-testid="assistant-phone-statusbar"], [data-testid="assistant-phone-dock-nav"]'));
          // Check ALL ancestor scrollports inside .ap-screen; only audit items currently scrolled inside every scrollport
          let scrolledOut = false;
          for (let anc = el.parentElement; anc && anc !== screen; anc = anc.parentElement) {
            const acs = getComputedStyle(anc);
            const scrollsY = acs.overflowY === "auto" || acs.overflowY === "scroll";
            const scrollsX = acs.overflowX === "auto" || acs.overflowX === "scroll";
            if (!scrollsY && !scrollsX) continue;
            const ar = anc.getBoundingClientRect();
            if (scrollsY && (r.top < ar.top + 1 || r.bottom > ar.bottom - 1)) { scrolledOut = true; break; }
            if (scrollsX && (r.left < ar.left + 1 || r.right > ar.right - 1)) { scrolledOut = true; break; }
          }
          if (scrolledOut) continue;
          if (r.left < sr.left - 1.5 || r.right > sr.right + 1.5 || r.top < sr.top - 1.5 || r.bottom > sr.bottom + 1.5) {
            boundsViolations.push({
              testId: el.getAttribute("data-testid"),
              cls: el.className,
              rect: { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom) },
              screen: { l: Math.round(sr.left), r: Math.round(sr.right), t: Math.round(sr.top), b: Math.round(sr.bottom) },
            });
          }
          if (!inStatusOrDock && !el.closest('.ap-inbox-filter-popover')) {
            if (r.top < contentTop - 1 || r.bottom > contentBottom + 1) {
              boundsViolations.push({
                kind: "chrome-overlap",
                testId: el.getAttribute("data-testid"),
                cls: el.className,
                top: Math.round(r.top),
                bottom: Math.round(r.bottom),
                contentTop: Math.round(contentTop),
                contentBottom: Math.round(contentBottom),
              });
            }
          }
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const topEl = document.elementFromPoint(cx, cy);
          const hits = Boolean(topEl && (topEl === el || el.contains(topEl) || topEl.contains(el) && el.tagName === "INPUT"));
          if (!hits) {
            occlusionViolations.push({
              testId: el.getAttribute("data-testid"),
              cls: el.className,
              text: (el.textContent || "").trim().slice(0, 24),
              hitTag: topEl?.tagName,
              hitClass: topEl?.className,
              hitTestId: topEl?.getAttribute?.("data-testid"),
            });
          }
        }

        // 5. Short assistant name & heading anti-over-truncation check
        const headTitle = statusBar.querySelector('.ap-head-title');
        const headTitleOk = headTitle ? (headTitle.scrollWidth <= headTitle.clientWidth + 1 && (headTitle.textContent || "").trim() === "小羊") : false;
        const pageHeading = screen.querySelector('.pso-title, .pso-sub-title, .pmo-title, .pfc-topbar-title, .ap-inbox-title');
        const pageHeadingOk = !pageHeading || !isVisible(pageHeading)
          ? true
          : (pageHeading.scrollWidth <= pageHeading.clientWidth + 1 && pageHeading.scrollHeight <= pageHeading.clientHeight + 2);

        // Emoji & native OS form check
        const hasEmoji = /\\p{Extended_Pictographic}/u.test(screen.innerText || "");
        const hasNativeSelect = [...screen.querySelectorAll('select')].some(el => el.getAttribute('aria-hidden') !== 'true');
        const hasNativeCheckbox = Boolean(screen.querySelector('input[type="checkbox"]'));

        const shellRect = shell.getBoundingClientRect();
        return {
          ok: true,
          overflowXViolations,
          squashViolations,
          boundsViolations,
          occlusionViolations,
          headTitleOk,
          headTitleText: headTitle?.textContent?.trim(),
          headTitleWidths: headTitle ? [headTitle.scrollWidth, headTitle.clientWidth] : null,
          pageHeadingOk,
          pageHeadingText: pageHeading?.textContent?.trim(),
          hasEmoji,
          hasNativeSelect,
          hasNativeCheckbox,
          clip: {
            x: Math.max(0, Math.floor(shellRect.left - 8)),
            y: Math.max(0, Math.floor(shellRect.top - 8)),
            width: Math.ceil(shellRect.width + 16),
            height: Math.ceil(shellRect.height + 16),
            scale: 2,
          },
        };
      })()`);

      assert.equal(report.ok, true, `${theme}/${pageSlug}: phone chrome missing`);
      // Park mouse at (0,0) before screenshot so prior click coords do not leave stray hover highlight
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
      await settle();
      // Capture clipped 2x phone screenshot BEFORE asserting so any failure is also inspectable visually
      const shot = await page.send("Page.captureScreenshot", { format: "png", clip: report.clip });
      writeFileSync(join(AUDIT_SCREENSHOT_DIR, `${theme}-${pageSlug}.png`), Buffer.from(shot.data, "base64"));

      assert.deepEqual(report.overflowXViolations, [], `${theme}/${pageSlug}: horizontal overflow detected`);
      assert.deepEqual(report.squashViolations, [], `${theme}/${pageSlug}: vertical squashing detected`);
      assert.deepEqual(report.boundsViolations, [], `${theme}/${pageSlug}: phone viewport/chrome bounds violation`);
      assert.deepEqual(report.occlusionViolations, [], `${theme}/${pageSlug}: elementFromPoint occlusion detected`);
      assert.equal(report.headTitleOk, true, `${theme}/${pageSlug}: statusbar assistant name "小羊" must render untruncated (${JSON.stringify(report.headTitleWidths)})`);
      assert.equal(report.pageHeadingOk, true, `${theme}/${pageSlug}: page heading "${report.pageHeadingText}" must not be clipped or truncated`);
      if (opts.expectShortTitle) {
        assert.equal(report.pageHeadingText, opts.expectShortTitle, `${theme}/${pageSlug}: expected heading ${opts.expectShortTitle}`);
      }
      assert.equal(report.hasEmoji, false, `${theme}/${pageSlug}: 0 Emoji allowed`);
      assert.equal(report.hasNativeSelect, false, `${theme}/${pageSlug}: 0 visible native <select> allowed`);
      assert.equal(report.hasNativeCheckbox, false, `${theme}/${pageSlug}: 0 native checkboxes allowed`);
    };

    /** Shift-Left computed-style contrast check for segmented controls and active filter pills. */
    const assertActiveControlContrast = async (
      theme: string,
      pageSlug: string,
      spec: {
        containerSel: string;
        activeSel: string;
        inactiveSel: string;
        requireElevatedOnTrack?: boolean;
        requirePillRadius?: boolean;
      },
    ) => {
      const res = await page.evalJson(`(() => {
        const parseRgba = (raw) => {
          const s = String(raw || "");
          const ms = s.match(/color\\(srgb\\s+([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+))?\\)/);
          if (ms) {
            return { r: +ms[1] * 255, g: +ms[2] * 255, b: +ms[3] * 255, a: ms[4] === undefined ? 1 : +ms[4] };
          }
          const m = s.match(/rgba?\\((\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?)(?:,\\s*(\\d+(?:\\.\\d+)?))?\\)/);
          if (!m) return { r: 0, g: 0, b: 0, a: 0 };
          return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
        };
        const compositeOver = (fg, bg) => ({
          r: fg.r * fg.a + bg.r * (1 - fg.a),
          g: fg.g * fg.a + bg.g * (1 - fg.a),
          b: fg.b * fg.a + bg.b * (1 - fg.a),
          a: 1,
        });
        const luma = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
        const maxDelta = (a, b) => Math.max(Math.abs(a.r - b.r), Math.abs(a.g - b.g), Math.abs(a.b - b.b));

        const screen = document.querySelector('[data-testid="assistant-phone-shell"] .ap-screen');
        const container = screen?.querySelector(${JSON.stringify(spec.containerSel)});
        const active = container?.querySelector(${JSON.stringify(spec.activeSel)});
        const inactive = container?.querySelector(${JSON.stringify(spec.inactiveSel)});
        if (!screen || !container || !active || !inactive) {
          return { ok: false, reason: "missing-nodes", found: { screen: Boolean(screen), container: Boolean(container), active: Boolean(active), inactive: Boolean(inactive) } };
        }
        const screenBg = parseRgba(getComputedStyle(screen).backgroundColor);
        const trackRaw = parseRgba(getComputedStyle(container).backgroundColor);
        const activeRaw = parseRgba(getComputedStyle(active).backgroundColor);
        const inactiveRaw = parseRgba(getComputedStyle(inactive).backgroundColor);
        const trackEff = compositeOver(trackRaw, screenBg);
        const activeEff = compositeOver(activeRaw, trackEff);
        const inactiveEff = compositeOver(inactiveRaw, trackEff);
        const activeColor = getComputedStyle(active).color;
        const inactiveColor = getComputedStyle(inactive).color;
        const radiusPx = parseFloat(getComputedStyle(active).borderTopLeftRadius || "0");
        return {
          ok: true,
          trackBg: getComputedStyle(container).backgroundColor,
          activeBg: getComputedStyle(active).backgroundColor,
          inactiveBg: getComputedStyle(inactive).backgroundColor,
          activeColor,
          inactiveColor,
          radiusPx,
          deltaActiveVsTrack: Math.round(maxDelta(activeEff, trackEff) * 10) / 10,
          deltaActiveVsInactive: Math.round(maxDelta(activeEff, inactiveEff) * 10) / 10,
          activeLuma: Math.round(luma(activeEff) * 10) / 10,
          trackLuma: Math.round(luma(trackEff) * 10) / 10,
        };
      })()`);
      assert.equal(res.ok, true, `${theme}/${pageSlug}: contrast target missing (${JSON.stringify(res)})`);
      assert.notEqual(res.activeBg, res.inactiveBg, `${theme}/${pageSlug}: active control bg must differ from inactive (${JSON.stringify(res)})`);
      assert.ok(res.deltaActiveVsInactive >= 8, `${theme}/${pageSlug}: active vs inactive bg contrast delta must be >= 8 (got ${JSON.stringify(res)})`);
      if (spec.requireElevatedOnTrack) {
        assert.notEqual(res.activeBg, res.trackBg, `${theme}/${pageSlug}: active segment bg must differ from track (${JSON.stringify(res)})`);
        assert.ok(res.deltaActiveVsTrack >= 8, `${theme}/${pageSlug}: active segment vs track delta must be >= 8 (got ${JSON.stringify(res)})`);
        assert.ok(res.activeLuma > res.trackLuma, `${theme}/${pageSlug}: active segment must be elevated/brighter than recessed track (got ${JSON.stringify(res)})`);
      }
      if (spec.requirePillRadius) {
        assert.ok(res.radiusPx >= 99, `${theme}/${pageSlug}: filter pill borderRadius must be pill-shaped >= 99px (got ${res.radiusPx}px)`);
        assert.notEqual(res.activeColor, res.inactiveColor, `${theme}/${pageSlug}: active filter pill text color must differ from inactive (${JSON.stringify(res)})`);
      }
    };

    await page.setViewport(1440, 900);

    for (const theme of ["light", "dark"] as const) {
      await page.evalJson(`window.seedFullAuditStage(${JSON.stringify(theme)})`);
      await wait("assistant-phone-shell");

      // 1. Tab 1: 消息 (Inbox + Thread Detail)
      await wait("assistant-phone-row-thr-design");
      await auditAndCapture(theme, "01-tab-messages", { expectShortTitle: "消息" });

      await clickTestId("assistant-phone-row-thr-design");
      await wait("assistant-phone-thread-view");
      await auditAndCapture(theme, "02-messages-thread");
      await clickTestId("assistant-phone-back-btn");
      await wait("assistant-phone-row-thr-design");

      // 2. Tab 2: 伙伴 (Friends + Add Partner + Peer Profile + Squad Team)
      await clickTestId("assistant-phone-tab-partners");
      await wait("assistant-phone-partners");
      await auditAndCapture(theme, "03-tab-partners");
      await assertActiveControlContrast(theme, "03-tab-partners", {
        containerSel: '[data-testid="phone-partner-directory-switch"]',
        activeSel: '.pk-btn[aria-pressed="true"]',
        inactiveSel: '.pk-btn[aria-pressed="false"]',
        requireElevatedOnTrack: true,
      });

      await clickTestId("phone-contact-row");
      await wait("phone-peer-profile");
      await auditAndCapture(theme, "04-partners-profile");
      await clickTestId("phone-partner-back");
      await wait("assistant-phone-partners");

      await clickTestId("phone-add-partner");
      await wait("phone-new-invite");
      await auditAndCapture(theme, "05-partners-add");
      await assertActiveControlContrast(theme, "05-partners-add", {
        containerSel: '.ap-partner-create .ap-inbox-filter',
        activeSel: '.pk-btn[aria-pressed="true"]',
        inactiveSel: '.pk-btn[aria-pressed="false"]',
        requireElevatedOnTrack: true,
      });
      await clickTestId("phone-partner-back");
      await wait("assistant-phone-partners");

      await clickTestId("assistant-phone-tab-contacts");
      await wait("phone-team-hub");
      await auditAndCapture(theme, "06-partners-team");
      await assertActiveControlContrast(theme, "06-partners-team", {
        containerSel: '[data-testid="phone-partner-directory-switch"]',
        activeSel: '.pk-btn[aria-pressed="true"]',
        inactiveSel: '.pk-btn[aria-pressed="false"]',
        requireElevatedOnTrack: true,
      });

      // 3. Tab 3: 动态 (Purified Feed + Detail)
      await clickTestId("assistant-phone-tab-journal");
      await wait("phone-journal-tab");
      await auditAndCapture(theme, "07-tab-journal", { expectShortTitle: "动态" });
      await assertActiveControlContrast(theme, "07-tab-journal", {
        containerSel: '.pfc-filters',
        activeSel: '.pfc-filter-pill[aria-pressed="true"]',
        inactiveSel: '.pfc-filter-pill[aria-pressed="false"]',
        requirePillRadius: true,
      });

      // 4. Tab 4: 记忆 (Unified Memory Core + Recall)
      await clickTestId("assistant-phone-tab-memo");
      await wait("phone-memory-tab");
      await auditAndCapture(theme, "08-tab-memory", { expectShortTitle: "记忆" });
      await assertActiveControlContrast(theme, "08-tab-memory", {
        containerSel: '.pmo-filters',
        activeSel: '.pmo-filter-pill[aria-pressed="true"]',
        inactiveSel: '.pmo-filter-pill[aria-pressed="false"]',
        requirePillRadius: true,
      });

      // 5. Tab 5: 设置 (Root — verify Hero Card >= 68px, 48px avatar, single guide row!)
      await clickTestId("assistant-phone-tab-settings");
      await wait("phone-settings-tab");
      const settingsHeroCheck = await page.evalJson(`(() => {
        const card = document.querySelector('[data-testid="phone-settings-profile-card"]');
        const av = card?.querySelector('.pso-avatar');
        const name = card?.querySelector('.pso-profile-name');
        const sub = card?.querySelector('.pso-profile-sub');
        const guideRows = [...document.querySelectorAll('.pso-nav-row, .pso-split-row')]
          .filter(el => (el.textContent || "").includes("引导"));
        return {
          cardHeight: card ? Math.round(card.getBoundingClientRect().height) : 0,
          avatarSize: av ? [Math.round(av.getBoundingClientRect().width), Math.round(av.getBoundingClientRect().height)] : [0, 0],
          nameUntruncated: name ? (name.scrollWidth <= name.clientWidth + 1 && name.textContent?.trim() === "小羊") : false,
          subVisible: sub ? sub.getBoundingClientRect().height >= 13 : false,
          guideRowCount: guideRows.length,
        };
      })()`);
      assert.ok(settingsHeroCheck.cardHeight >= 68, `${theme}/settings: hero profile card must be >= 68px (got ${settingsHeroCheck.cardHeight}px)`);
      assert.ok(settingsHeroCheck.avatarSize[0] >= 44 && settingsHeroCheck.avatarSize[1] >= 44, `${theme}/settings: hero avatar must be ~48px (got ${JSON.stringify(settingsHeroCheck.avatarSize)})`);
      assert.equal(settingsHeroCheck.nameUntruncated, true, `${theme}/settings: hero name "小羊" must be untruncated`);
      assert.equal(settingsHeroCheck.subVisible, true, `${theme}/settings: hero subtitle must be completely visible`);
      assert.equal(settingsHeroCheck.guideRowCount, 1, `${theme}/settings: duplicate guide rows must be consolidated into 1 single row (got ${settingsHeroCheck.guideRowCount})`);
      await auditAndCapture(theme, "09-tab-settings", { expectShortTitle: "设置" });

      // 6. Subpage: 回复方式 (ACP mode + API mode)
      await clickTestId("phone-settings-reply-row");
      await wait("phone-settings-subpage-reply");
      await clickTestId("assistant-mode-acp-btn");
      await auditAndCapture(theme, "10-sub-reply-acp", { expectShortTitle: "回复方式" });
      await assertActiveControlContrast(theme, "10-sub-reply-acp", {
        containerSel: '.pso-segmented',
        activeSel: '.pso-seg-btn.is-active',
        inactiveSel: '.pso-seg-btn:not(.is-active)',
        requireElevatedOnTrack: true,
      });

      await clickTestId("assistant-mode-model-btn");
      await auditAndCapture(theme, "11-sub-reply-api", { expectShortTitle: "回复方式" });
      await assertActiveControlContrast(theme, "11-sub-reply-api", {
        containerSel: '.pso-segmented',
        activeSel: '.pso-seg-btn.is-active',
        inactiveSel: '.pso-seg-btn:not(.is-active)',
        requireElevatedOnTrack: true,
      });
      await clickTestId("assistant-mode-acp-btn");

      await clickTestId("phone-settings-subpage-back");
      await wait("phone-settings-tab");

      // 7. Subpage: 服务商与模型 + Drill into existing provider + Drill into Add Provider
      await clickTestId("phone-settings-models-row");
      await wait("phone-settings-subpage-models");
      await auditAndCapture(theme, "12-sub-models", { expectShortTitle: "服务商与模型" });

      const firstProviderRowId = await page.evalJson(`document.querySelector('[data-testid^="drawer-provider-row-"]')?.getAttribute("data-testid") || ""`);
      assert.ok(firstProviderRowId, `${theme}/models: expected at least one provider row`);
      await clickTestId(firstProviderRowId);
      await wait("drawer-provider-drill-back");
      await auditAndCapture(theme, "13-sub-provider-detail", { expectShortTitle: "服务商与模型" });
      await clickTestId("drawer-provider-drill-back");
      await wait("drawer-add-provider-btn");

      await clickTestId("drawer-add-provider-btn");
      await wait("drawer-provider-drill-back");
      await auditAndCapture(theme, "14-sub-provider-add", { expectShortTitle: "服务商与模型" });
      await clickTestId("drawer-provider-drill-back");
      await wait("drawer-add-provider-btn");

      await clickTestId("phone-settings-subpage-back");
      await wait("phone-settings-tab");

      // 8. Subpage: 名字与语音 (Top avatar selector + voice toggle + style expanded)
      await clickTestId("phone-settings-voice-row");
      await wait("phone-settings-subpage-voice");
      await wait("phone-voice-avatar-strip");
      await auditAndCapture(theme, "15-sub-voice-identity", { expectShortTitle: "名字与语音" });

      await clickTestId("assistant-style-toggle-btn");
      await wait("assistant-style-instruction-input");
      await auditAndCapture(theme, "16-sub-voice-style-expanded", { expectShortTitle: "名字与语音" });

      await clickTestId("phone-settings-subpage-back");
      await wait("phone-settings-tab");

      // 9. Subpage: 快速引导
      await clickTestId("phone-settings-guide-row");
      await wait("phone-settings-subpage-guide");
      await auditAndCapture(theme, "17-sub-guide", { expectShortTitle: "快速引导" });

      await clickTestId("phone-settings-subpage-back");
      await wait("phone-settings-tab");

      // 10. Subpage: 来源与外部渠道
      await clickTestId("phone-settings-sources-row");
      await wait("phone-source-hub");
      await auditAndCapture(theme, "18-sub-sources");
      await clickTestId("phone-command-back");
      await wait("phone-settings-tab");

      // 11. Subpage: 手机外观装扮
      await clickTestId("phone-settings-dress-row");
      await wait("phone-dressup-studio");
      await auditAndCapture(theme, "19-sub-dress");
      await clickTestId("phone-command-back");
      await wait("phone-settings-tab");
    }

    assert.deepEqual(page.pageErrors, [], `Expected 0 page errors: ${JSON.stringify(page.pageErrors)}`);
    assert.deepEqual(page.consoleErrors, [], `Expected 0 console errors: ${JSON.stringify(page.consoleErrors)}`);
  });
});
