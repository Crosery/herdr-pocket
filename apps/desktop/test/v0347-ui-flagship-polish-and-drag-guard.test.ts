import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { botModelToChat } from "@herdr-pocket/protocol";
import { BOT_AVATAR_IDS } from "../src/lib/botAvatars.ts";
import { stageWorkspaceDragItem } from "../src/lib/dropPreview.ts";
import { isGenericLocalEngineLabel, resolveCleanHarnessDisplayLabel } from "../src/lib/modelLabelPolish.ts";
import { filterTrustedOsDraggedItems, shouldTrustOsDraggedItems } from "../src/lib/osDragMatch.ts";
import type { DraggedOsItem, DroppedDataSnapshot } from "../src/lib/finderDrop.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export default {};", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const readSrc = (rel: string) => readFileSync(resolve(DESKTOP_ROOT, "src", rel), "utf8");
const EMOJI_RE = /\p{Extended_Pictographic}/u;

const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { AssistantStartFooter } = await import("../src/components/AssistantStart.tsx");
const { mergeAcpHarnessCatalog } = await import("../src/components/AcpHarnessGridPicker.tsx");
const { CollabProfileFields, collabProfileDraft } = await import("../src/components/CollabBotConfigPanel.tsx");
const { RoomConversation } = await import("../src/components/CollabBotDirectStage.tsx");
const { collabClient } = await import("../src/components/collabBotClient.ts");
const { conversationPresence } = await import("../src/components/ConversationPresence.tsx");
const { selectLatestConversationContext } = await import("../src/lib/assistantScrollFocus.ts");
const { normalizeBotRoomRecord } = await import("../src/lib/botCollaborationClient.ts");
const { liveStore } = await import("../src/lib/store.ts");

describe("T-034 & T-036 CSS flagship polish guardrails", () => {
  const polishCss = readSrc("styles/ui-flagship-polish.css");

  test("collapsed macOS overlay brand blends into 42px topbar without protruding white box or :has()", () => {
    assert.equal(polishCss.includes(":has("), false, "ui-flagship-polish.css must contain zero :has()");
    assert.equal(/#(?:fff|000)(?:fff|000)?\b/i.test(polishCss), false, "must avoid literal #fff/#000");
    assert.equal(EMOJI_RE.test(polishCss), false, "must contain zero emoji");

    assert.match(polishCss, /\.v3\.collapsed \.v3-sidebar::before\s*\{[^}]*height:\s*42px;[^}]*background:\s*var\(--v3-tabbar-bg\)/);
    assert.match(polishCss, /\.v3\.collapsed \.v3-primary-nav\s*\{[^}]*border-right:\s*1px solid var\(--v3-border\)/);
    assert.match(polishCss, /\.v3\.collapsed \.v3-brand\s*\{[^}]*width:\s*auto;[^}]*background:\s*transparent;[^}]*border-bottom:\s*0;/);
    assert.match(polishCss, /\.v3\.collapsed:not\(\.is-assistant-mode\) \.v3-brand::after\s*\{[^}]*width:\s*1px;[^}]*height:\s*14px;/);
    assert.match(polishCss, /\.v3\.collapsed \.v3-tabs\.lights\s*\{[^}]*padding-left:\s*calc\(var\(--tl-safe-left,\s*88px\)/);
  });

  test("ToastProvider mounts centered bottom HUD class and ui-flagship-polish.css guards all pause states", () => {
    const html = renderToStaticMarkup(h(ToastProvider, null, h("div", null, "ok")));
    assert.match(html, /class="toast-viewport pk-toast-hud"/);

    assert.match(
      polishCss,
      /:root \.v3-root ~ \.toast-viewport\.pk-toast-hud\.pk-toast-hud[\s\S]*?top:\s*auto;[\s\S]*?bottom:\s*calc\(168px \+ var\(--safe-bottom,\s*0px\)\);[\s\S]*?left:\s*50%;[\s\S]*?transform:\s*translateX\(-50%\);/,
    );
    for (const pauseAttr of ['html[data-app-focused="false"]', ":root[data-idle]", ":root[data-calm]", ":root[data-blurred]", ":root[data-user-idle]"]) {
      assert.ok(polishCss.includes(`${pauseAttr} .pk-toast-hud .toast-item`), `pause guard missing for ${pauseAttr}`);
    }
    assert.match(polishCss, /\.pk-btn\.danger\s*\{[^}]*background:\s*var\(--pk-danger-bg\)/);
    assert.match(polishCss, /\.pk-btn\.danger:disabled\s*\{[^}]*background:\s*var\(--surface-3\)/);
    assert.match(polishCss, /\.pk-quota-alert-dock\.is-work\.is-split\s*\{[^}]*top:\s*auto;[^}]*bottom:\s*34px;/);
    assert.match(polishCss, /\.v3-pane-head\s*>\s*\.v3-pane-right\s*\{[^}]*overflow:\s*hidden;/);
    assert.match(polishCss, /@container\s+panehead\s*\(max-width:\s*500px\)/);
    assert.match(polishCss, /\.v3\.collapsed \.v3-brand\.is-solo-search \.v3-brand-search/);
    assert.match(polishCss, /\.assistant-pane-root \.bubble-row\.assistant\.is-card > \.pk-card\.soft/);
    assert.match(polishCss, /\.pk-quota-alert-dock\.is-assistant\s*\{[^}]*top:\s*114px;/);
    assert.match(polishCss, /\.pk-quota-alert-dock\.is-mobile\s*\{[^}]*bottom:\s*calc\(202px/);
    assert.match(polishCss, /\.pk-dialog:not\(\.is-portal\):not\(\.is-immersive\):not\(\.hp-identity-modal\)/);
    assert.match(polishCss, /html\[data-app-focused="false"\] \.hp-identity-modal/);
    assert.match(polishCss, /\.cb-modal \.cb-section-label > svg\s*\{[^}]*color:\s*var\(--muted\)/);
  });
});

describe("T-036-3 Collab bot 1:1 hero canvas and plain-Chinese profile copy", () => {
  test("empty 1:1 direct stage renders quiet edge header and centered 68px hero avatar, switching to compact header when messages exist", () => {
    const botId = "analyst";
    const roomId = "topic-empty";
    const bot = { projectId: botId, name: "小研", specialty: "架构推演", avatarId: BOT_AVATAR_IDS[0]! };
    const settings = { bot, chatModel: botModelToChat({}), profile: { revision: "r1" } };
    const presence = conversationPresence({
      busy: false,
      text: "",
      blockedCount: 0,
      context: selectLatestConversationContext([]),
    });
    const noop = () => {};

    const prevLive = liveStore.get();
    liveStore.set({ ...prevLive, link: "online" });
    try {
      const emptyRoom = normalizeBotRoomRecord({
        roomId,
        kind: "direct",
        directBotId: botId,
        memberBotIds: [botId],
        sequence: 0,
        messages: [],
      })!;
      let emptyStartLayout = false;
      const emptyHtml = renderToStaticMarkup(
        h(
          ToastProvider,
          null,
          h(RoomConversation, {
            client: collabClient(botId),
            room: emptyRoom,
            settings,
            setSettings: noop,
            topics: [{ roomId, topicName: "默认话题" }],
            choose: noop,
            configure: noop,
            create: noop,
            home: noop,
            roster: noop,
            render(turn) {
              emptyStartLayout = turn.stage.isStartLayout;
              return h("div", null, turn.header(presence), turn.startHero?.(presence), turn.before);
            },
          }),
        ),
      );
      assert.equal(emptyStartLayout, true);
      assert.match(emptyHtml, /class="cb-header is-start"/);
      assert.doesNotMatch(emptyHtml, /class="cb-title"/, "empty start header must not duplicate bot title inline");
      assert.match(emptyHtml, /data-testid="collab-hero-avatar-btn"/);
      assert.match(emptyHtml, /width:68px;height:68px/);
      assert.match(emptyHtml, /<h1 class="cb-hero-title">小研<\/h1>/);
      assert.match(emptyHtml, /架构推演 · 跟随主助理/);
      assert.equal(EMOJI_RE.test(emptyHtml), false);

      const activeRoom = normalizeBotRoomRecord({
        roomId: "topic-active",
        kind: "direct",
        directBotId: botId,
        memberBotIds: [botId],
        sequence: 1,
        messages: [{ role: "user", messageId: "m1", text: "看下接口", sequence: 1 }],
      })!;
      let activeStartLayout = true;
      const activeHtml = renderToStaticMarkup(
        h(
          ToastProvider,
          null,
          h(RoomConversation, {
            client: collabClient(botId),
            room: activeRoom,
            settings,
            setSettings: noop,
            topics: [{ roomId: "topic-active", topicName: "默认话题" }],
            choose: noop,
            configure: noop,
            create: noop,
            home: noop,
            roster: noop,
            render(turn) {
              activeStartLayout = turn.stage.isStartLayout;
              return h("div", null, turn.header(presence), turn.startHero?.(presence));
            },
          }),
        ),
      );
      assert.equal(activeStartLayout, false);
      assert.doesNotMatch(activeHtml, /cb-header is-start/);
      assert.match(activeHtml, /class="cb-title"/);
      assert.doesNotMatch(activeHtml, /collab-hero-avatar-btn/);
    } finally {
      liveStore.set(prevLive);
    }
  });

  test("CollabProfileFields replaces visible English jargon with plain Chinese while keeping semantic data-section anchors", () => {
    const draft = collabProfileDraft(
      {
        bot: { projectId: "analyst", name: "小研", specialty: "复核", allowedTools: [] },
        profile: { revision: "r1", soul: "", memory: "", notes: "", routines: [] },
        chatModel: botModelToChat({}),
      },
      BOT_AVATAR_IDS[0]!,
    );
    const html = renderToStaticMarkup(
      h(CollabProfileFields, { draft, update: () => {}, addRoutine: () => {}, setConfirm: () => {} }),
    );
    assert.ok(html.includes("性格与擅长"), "must show plain Chinese copy for soul/skills");
    assert.ok(html.includes("专属记忆"), "must show plain Chinese copy for memory");
    assert.ok(html.includes("定时巡检"), "must show plain Chinese copy for routines");
    assert.equal(html.includes("SOUL · Skills"), false, "must not expose raw SOUL · Skills jargon");
    assert.equal(html.includes("MEMORY ·"), false, "must not expose raw MEMORY · jargon");
    assert.equal(html.includes("Routines ·"), false, "must not expose raw Routines · jargon");
    assert.ok(html.includes('data-section="SOUL"'));
    assert.ok(html.includes('data-section="MEMORY"'));
    assert.ok(html.includes('data-section="Routines"'));
  });
});

describe("T-036-4 Clean model labels and removal of redundant zero-state strip", () => {
  test("modelLabelPolish rejects generic engine jargon and resolves canonical brand/model names", () => {
    for (const bad of ["", "  ", "本地推理引擎", "本地引擎", "电脑智能体", "Local Inference Engine", "ACP Engine"]) {
      assert.equal(isGenericLocalEngineLabel(bad), true, `expected generic: ${bad}`);
    }
    for (const good of ["Claude Code", "Codex", "Gemini CLI", "GPT-5.4"]) {
      assert.equal(isGenericLocalEngineLabel(good), false, `expected clean: ${good}`);
    }

    assert.equal(
      resolveCleanHarnessDisplayLabel({ id: "claude", label: "本地推理引擎" }),
      "Claude Code",
    );
    assert.equal(
      resolveCleanHarnessDisplayLabel({ id: "claude", label: "本地推理引擎", model: "claude-sonnet-4-6" }),
      "Claude Sonnet 4.6",
    );
    assert.equal(
      resolveCleanHarnessDisplayLabel({
        id: "local-custom",
        label: "本地推理引擎",
        models: [{ id: "qwen3-coder-plus" }],
      }),
      "Qwen3 Coder Plus",
    );
    assert.equal(
      resolveCleanHarnessDisplayLabel({ id: "", label: "本地推理引擎" }),
      "选择模型",
    );

    const merged = mergeAcpHarnessCatalog([
      { id: "claude", label: "本地推理引擎", command: "claude", available: true },
      { id: "custom-local", label: "本地推理引擎", command: "custom", available: true, models: [{ id: "gpt-5.4" }] },
    ]);
    const claudeOpt = merged.find((item) => item.id === "claude");
    const customOpt = merged.find((item) => item.id === "custom-local");
    assert.equal(claudeOpt?.label, "Claude Code");
    assert.equal(customOpt?.label, "GPT-5.4");
    assert.ok(merged.every((item) => !item.label.includes("本地推理引擎")));
  });

  test("AssistantStartFooter removes redundant zero-state ready banner and 免填密钥 copy", () => {
    const html = renderToStaticMarkup(
      h(AssistantStartFooter, {
        stageState: {
          kind: "ready_empty",
          isStartLayout: true,
          canRetryLoad: false,
          canSend: true,
          statusLine: null,
          hasVisibleMessages: false,
        },
        hasPriorContext: false,
        needsYouItem: null,
        readyLocalHarness: { id: "claude", label: "Claude Code" },
        showZeroStateHarnessHint: true,
        showOnboardingLink: true,
        onSelectSuggestion: () => {},
        onOpenNeedsYou: () => {},
        onPickEngine: () => {},
        onOpenOnboarding: () => {},
      }),
    );
    assert.equal(html.includes("assistant-zero-state-ready-banner"), false);
    assert.equal(html.includes("已发现本机"), false);
    assert.equal(html.includes("免填密钥"), false);
    assert.equal(html.includes("本地推理引擎"), false);
  });
});

describe("T-027 Stale macOS drag pasteboard guard and workspace media preview", () => {
  const staleFinderDoc: DraggedOsItem = {
    path: "/workspace/demo/old-spec.pdf",
    name: "old-spec.pdf",
    isDir: false,
    size: 4096,
  };

  test("rejects stale OS drag pasteboard when browser/app drops an unrelated file or unnamed blob", () => {
    const browserImageDrop: DroppedDataSnapshot = {
      files: [new File([new Uint8Array([137, 80, 78, 71])], "screenshot.png", { type: "image/png" })],
      entries: [],
    };
    assert.equal(shouldTrustOsDraggedItems(browserImageDrop, [staleFinderDoc]), false);
    assert.deepEqual(filterTrustedOsDraggedItems(browserImageDrop, [staleFinderDoc]), []);

    const unnamedBlobDrop: DroppedDataSnapshot = {
      files: [new File([new Uint8Array([1, 2, 3])], "", { type: "image/png" })],
      entries: [],
    };
    assert.equal(shouldTrustOsDraggedItems(unnamedBlobDrop, [staleFinderDoc]), false);
    assert.deepEqual(filterTrustedOsDraggedItems(unnamedBlobDrop, [staleFinderDoc]), []);
  });

  test("trusts matching Finder drag including Unicode NFD/NFC normalization and pure empty-snapshot folder drags", () => {
    const nfcName = "caf\u00e9.png";
    const nfdName = "cafe\u0301.png";
    const osItem: DraggedOsItem = {
      path: `/workspace/demo/${nfdName}`,
      name: nfdName,
      isDir: false,
      size: 2048,
    };
    const matchingSnap: DroppedDataSnapshot = {
      files: [new File(["img"], nfcName, { type: "image/png" })],
      entries: [],
    };
    assert.equal(shouldTrustOsDraggedItems(matchingSnap, [osItem]), true);
    assert.deepEqual(filterTrustedOsDraggedItems(matchingSnap, [osItem]), [osItem]);

    const folderOnlySnap: DroppedDataSnapshot = { files: [], entries: [] };
    const osFolder: DraggedOsItem = {
      path: "/workspace/demo/design-assets",
      name: "design-assets",
      isDir: true,
      size: 0,
    };
    assert.equal(shouldTrustOsDraggedItems(folderOnlySnap, [osFolder]), true);
    assert.deepEqual(filterTrustedOsDraggedItems(folderOnlySnap, [osFolder]), [osFolder]);
  });

  test("all desktop drop targets route readOsDraggedPaths through filterTrustedOsDraggedItems", () => {
    for (const rel of ["views/AgentsView.tsx", "components/TerminalSurface.tsx", "views/AssistantView.tsx"]) {
      const src = readSrc(rel);
      assert.match(
        src,
        /filterTrustedOsDraggedItems\([^)]*await readOsDraggedPaths\(\)/,
        `${rel} must guard readOsDraggedPaths() via filterTrustedOsDraggedItems`,
      );
    }
  });

  test("stageWorkspaceDragItem populates local previewUrl for same-host image/video and omits it for text, dirs, and remote hosts", () => {
    const localImg = stageWorkspaceDragItem(
      {
        agentKey: "host-a/ag-1",
        hostId: "host-a",
        relPath: "assets/banner.png",
        absPath: "/workspace/demo/assets/banner.png",
        name: "banner.png",
        kind: "file",
      },
      "host-a",
    );
    assert.equal(localImg.kind, "image");
    assert.equal(localImg.hostRef, "/workspace/demo/assets/banner.png");
    assert.equal(
      localImg.previewUrl,
      "pocket-local://localhost/file?path=%2Fworkspace%2Fdemo%2Fassets%2Fbanner.png",
    );

    const localVideo = stageWorkspaceDragItem(
      {
        agentKey: "host-a/ag-1",
        hostId: "host-a",
        relPath: "clips/walkthrough.mp4",
        absPath: "/workspace/demo/clips/walkthrough.mp4",
        name: "walkthrough.mp4",
        kind: "file",
      },
      "host-a",
    );
    assert.equal(localVideo.kind, "video");
    assert.equal(
      localVideo.previewUrl,
      "pocket-local://localhost/file?path=%2Fworkspace%2Fdemo%2Fclips%2Fwalkthrough.mp4",
    );

    const localCode = stageWorkspaceDragItem(
      {
        agentKey: "host-a/ag-1",
        hostId: "host-a",
        relPath: "src/index.ts",
        absPath: "/workspace/demo/src/index.ts",
        name: "index.ts",
        kind: "file",
      },
      "host-a",
    );
    assert.equal(localCode.previewUrl, undefined);

    const localDir = stageWorkspaceDragItem(
      {
        agentKey: "host-a/ag-1",
        hostId: "host-a",
        relPath: "assets",
        absPath: "/workspace/demo/assets",
        name: "assets",
        kind: "dir",
      },
      "host-a",
    );
    assert.equal(localDir.previewUrl, undefined);

    const remoteImg = stageWorkspaceDragItem(
      {
        agentKey: "host-a/ag-1",
        hostId: "host-a",
        relPath: "assets/banner.png",
        absPath: "/workspace/demo/assets/banner.png",
        name: "banner.png",
        kind: "file",
      },
      "host-b",
    );
    assert.equal(remoteImg.hostRef, "./assets/banner.png");
    assert.equal(remoteImg.previewUrl, undefined);
  });
});
