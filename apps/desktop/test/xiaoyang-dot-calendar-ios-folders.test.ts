import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultClientConfig } from "@herdr-pocket/protocol";
import {
  buildAssistantMessageWithAttachments,
  createAttachmentFromDroppedText,
  createAttachmentFromOsPath,
  type AssistantAttachment,
} from "../src/lib/assistantAttachments.ts";
import { endSpaceDrag, getActiveSpaceDrag, hasSpaceDrag, readSpaceDrag, startSpaceDrag } from "../src/lib/fileDrag.ts";
import {
  combineSpacesIntoGroup,
  moveSpaceIntoGroup,
  removeSpaceFromGroup,
  resetSpaceGroupsForTest,
  spaceGroupsStore,
} from "../src/lib/spaceGroupsStore.ts";
import {
  computeTaskTriggerAt,
  createTaskCard,
  taskBoardStore,
  updateTaskCard,
} from "../src/lib/taskBoardStore.ts";

const DESKTOP_ROOT = fileURLToPath(new URL("..", import.meta.url));
const readSrc = (rel: string) => readFileSync(join(DESKTOP_ROOT, rel), "utf8");

describe("Track B Desktop: ChatGPT/Dot Stage, iOS Space Folders, Calendar Scheduling, Dual-Driver Studio & Swarm Stickers", () => {
  test("experimental.spaceGroups defaults to true and iOS drag-in / drag-out / recombine works deterministically", () => {
    assert.equal(defaultClientConfig().experimental?.spaceGroups, true);
    resetSpaceGroupsForTest([]);

    const labels: Record<string, string> = {
      "dev-a/sp-1": "后端服务",
      "dev-a/sp-2": "前端界面",
      "dev-a/sp-3": "运维",
      "dev-a/sp-4": "测试",
      "dev-a/sp-5": "文档",
    };
    const nameOf = (k: string) => labels[k] ?? k;

    // Drag standalone B onto standalone A -> creates 2-item folder
    const g1 = combineSpacesIntoGroup("dev-a/sp-1", "dev-a/sp-2", nameOf);
    assert.ok(g1);
    assert.equal(g1.spaceKeys.length, 2);

    // Drag standalone C into folder g1
    moveSpaceIntoGroup("dev-a/sp-3", g1.id, nameOf);
    assert.equal(spaceGroupsStore.get().groups.find((g) => g.id === g1.id)?.spaceKeys.length, 3);

    // Drag standalone D onto standalone E -> second folder g2
    const g2 = combineSpacesIntoGroup("dev-a/sp-4", "dev-a/sp-5", nameOf);
    assert.ok(g2);
    assert.equal(spaceGroupsStore.get().groups.length, 2);

    // Recombine: move sp-3 from g1 directly into g2
    moveSpaceIntoGroup("dev-a/sp-3", g2.id, nameOf);
    assert.deepEqual(
      spaceGroupsStore.get().groups.find((g) => g.id === g1.id)?.spaceKeys,
      ["dev-a/sp-2", "dev-a/sp-1"],
    );
    assert.deepEqual(
      spaceGroupsStore.get().groups.find((g) => g.id === g2.id)?.spaceKeys,
      ["dev-a/sp-5", "dev-a/sp-4", "dev-a/sp-3"],
    );

    // Drag out sp-2 from 2-item folder g1 -> auto-dissolves g1 cleanly
    removeSpaceFromGroup(g1.id, "dev-a/sp-2");
    assert.equal(spaceGroupsStore.get().groups.find((g) => g.id === g1.id), undefined);
    assert.equal(spaceGroupsStore.get().groups.length, 1);

    // WKWebView DataTransfer fallback via module drag state
    const emptyEvent = {
      dataTransfer: { effectAllowed: "", setData: () => {}, types: [] as string[], getData: () => "" },
    } as unknown as React.DragEvent<HTMLElement>;
    startSpaceDrag(emptyEvent, "dev-a/sp-4", g2.id);
    assert.equal(hasSpaceDrag(emptyEvent), true);
    assert.deepEqual(readSpaceDrag(emptyEvent), { spaceKey: "dev-a/sp-4", fromGroupId: g2.id });
    assert.equal(getActiveSpaceDrag()?.fromGroupId, g2.id);
    endSpaceDrag();
    assert.equal(hasSpaceDrag(emptyEvent), false);
    assert.equal(getActiveSpaceDrag(), null);
  });

  test("Assistant flexible attachments format dropped files, workspace paths, images, and text snippets cleanly", () => {
    const fileAtt = createAttachmentFromOsPath("/Users/demo/project/README.md", false);
    const txtAtt = createAttachmentFromDroppedText("ERROR: connection refused on 7421");
    assert.ok(txtAtt);
    const imgAtt: AssistantAttachment = {
      id: "att-img",
      kind: "image",
      name: "mockup.png",
      mime: "image/png",
      size: 12_345,
      previewUrl: "data:image/png;base64,AAAA",
    };
    const payload = buildAssistantMessageWithAttachments("帮我看看这几个东西", [fileAtt, txtAtt, imgAtt]);
    assert.match(payload, /帮我看看这几个东西/);
    assert.match(payload, /\/Users\/demo\/project\/README\.md/);
    assert.match(payload, /ERROR: connection refused on 7421/);
    assert.match(payload, /mockup\.png/);

    // Attachments without typed text still produce a clear non-empty message
    const attachOnly = buildAssistantMessageWithAttachments("", [fileAtt]);
    assert.match(attachOnly, /README\.md/);
  });

  test("Calendar task store computes triggerAt from dateKey + scheduledTime and resets watermark on forward reschedule", () => {
    taskBoardStore.resetForTest({ tasks: [], feeds: [] });
    const ts = computeTaskTriggerAt("2026-12-14", "09:30-10:30");
    assert.equal(typeof ts, "number");
    assert.equal(computeTaskTriggerAt("backlog", "09:30"), undefined);
    assert.equal(computeTaskTriggerAt("2026-12-14", "99:99"), undefined);
    // Exact parity with Relay/Protocol across DST gaps, overlaps (60m & 30m) and nonexistent dates
    assert.equal(computeTaskTriggerAt("2026-02-30", "09:00", "Asia/Shanghai"), undefined);
    assert.equal(computeTaskTriggerAt("2026-03-08", "02:30", "America/New_York"), undefined);
    assert.equal(
      computeTaskTriggerAt("2026-10-25", "02:30", "Europe/Berlin"),
      Date.parse("2026-10-25T02:30:00+02:00"),
    );
    assert.equal(
      computeTaskTriggerAt("2026-04-05", "01:45", "Australia/Lord_Howe"),
      Date.parse("2026-04-05T01:45:00+11:00"),
    );
    // Explicit ISO instant is preserved verbatim on createTaskCard
    const explicitSecondBerlin = Date.parse("2026-10-25T02:30:00+01:00");
    const explicitCard = createTaskCard({
      title: "显式重叠瞬时测试",
      dateKey: "2026-10-25",
      scheduledTime: "02:30",
      triggerAt: explicitSecondBerlin,
    });
    assert.equal(explicitCard.triggerAt, explicitSecondBerlin);
    // Invalid dateKey never silently rolls into March 2
    const invalidDateCard = createTaskCard({ title: "无效日期守卫", dateKey: "2026-02-30" });
    assert.notEqual(invalidDateCard.dateKey, "2026-02-30");
    assert.notEqual(invalidDateCard.dateKey, "2026-03-02");

    const card = createTaskCard({
      title: "检查线上日志",
      dateKey: "2026-12-14",
      scheduledTime: "09:30",
    });
    assert.equal(card.scheduledTime, "09:30");
    assert.equal(card.triggerAssistant, true);
    assert.equal(card.triggerAt, computeTaskTriggerAt("2026-12-14", "09:30"));

    // Simulate triggered watermark, then reschedule forward -> watermark cleared
    const triggered = updateTaskCard(card.id, { lastTriggeredAt: card.triggerAt! + 1000 });
    assert.ok(triggered?.lastTriggeredAt);
    const moved = updateTaskCard(card.id, { dateKey: "2026-12-15", scheduledTime: "10:00" });
    assert.equal(moved?.triggerAt, computeTaskTriggerAt("2026-12-15", "10:00"));
    assert.equal(moved?.lastTriggeredAt, undefined);
  });

  test("ChatGPT/Dot unified sidebar, centered stage, Grok thinking orb, Calendar source, Web Search config & Swarm stickers invariants", () => {
    const shell = readSrc("src/shell/DesktopShell.tsx");
    const sidebar = readSrc("src/shell/ShellSidebar.tsx");
    const stage = readSrc("src/components/PureAssistantStage.tsx");
    const asstView = readSrc("src/views/AssistantView.tsx");
    const orb = readSrc("src/components/AssistantThinkingOrb.tsx");
    const providers = readSrc("src/views/settings/ProvidersSection.tsx");
    const swarm = readSrc("src/components/harnesses/SwarmHiveVisuals.tsx");
    const swarmCss = readSrc("src/styles/subagent-composer.css");
    const shellCss = readSrc("src/styles/shell.css");
    const callCss = readSrc("src/styles/assistant-call.css");

    // 1. Left sidebar persists in DesktopShell across Work & Assistant, with primary nav in sidebar
    assert.match(shell, /v3-stage-surface/);
    assert.match(sidebar, /v3-primary-nav/);
    assert.match(sidebar, /v3-space-dragout-zone/);
    assert.match(sidebar, /v3-space-folder-grid/);

    // 2. Centered stage has zero permanent right-hand .v3-asst-rail, uses PocketModal sheets, includes Calendar Source & Web Search config
    assert.doesNotMatch(stage, /className="v3-asst-rail"/);
    assert.match(stage, /assistant-source-calendar/);
    assert.match(stage, /assistant-websearch-config-toggle/);
    assert.match(stage, /日历定时任务/);
    assert.match(stage, /网络搜索与网页阅读/);

    // 3. Grok Orbital + ChatGPT Dot thinking animation & centered mascot welcome
    assert.match(asstView, /AssistantThinkingOrb/);
    assert.match(asstView, /asst-dot-mascot-anchor/);
    assert.match(orb, /asst-think-ring/);
    assert.match(orb, /asst-think-orbit/);

    // 4. Unified Dual-Driver Studio in ProvidersSection (Cloud Model + Local Agent Harness)
    assert.match(providers, /AgentHarnessDriverPanel/);
    assert.match(providers, /本地 Agent Harness/);

    // 5. Swarm Queen & Worker brand WebP stickers exist, valid WEBP headers, bounded roster height, quotes stripped
    const queenPath = join(DESKTOP_ROOT, "public/assets/swarm/queen.webp");
    const workerPath = join(DESKTOP_ROOT, "public/assets/swarm/worker.webp");
    assert.equal(existsSync(queenPath), true, "queen.webp must exist");
    assert.equal(existsSync(workerPath), true, "worker.webp must exist");
    assert.equal(readFileSync(queenPath).subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(readFileSync(workerPath).subarray(0, 4).toString("ascii"), "RIFF");
    assert.match(swarm, /assetUrl\("swarm\/queen\.webp"\)/);
    assert.match(swarm, /assetUrl\("swarm\/worker\.webp"\)/);
    assert.match(swarm, /<polygon/);
    assert.match(swarmCss, /\.swarm-roster-list\s*\{[^}]*max-height:\s*220px/s);
    assert.match(swarmCss, /\.swarm-roster-list\s*\{[^}]*overflow-y:\s*auto/s);

    // 6. CSS hygiene: zero :has( in new/assistant/swarm/taskboard styles, zero native checkbox/select/confirm
    for (const cssText of [callCss, swarmCss, readSrc("src/styles/task-board.css")]) {
      assert.doesNotMatch(cssText, /:has\(/);
    }
    assert.doesNotMatch(shellCss.slice(shellCss.indexOf(".v3-primary-nav")), /:has\(/);
    assert.doesNotMatch(stage, /<select\b|window\.confirm\(/);
  });
});
