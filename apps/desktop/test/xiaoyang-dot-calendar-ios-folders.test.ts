import { checkPhoneSources } from "./_phoneSourceRuntime.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultClientConfig, type Agent } from "@herdr-pocket/protocol";
import { resolveEffectiveDriverAgent } from "../src/lib/assistantDriver.ts";
import {
  buildAssistantMessageWithAttachments,
  createAttachmentFromDroppedText,
  createAttachmentFromOsPath,
  isReferenceOnlyAttachment,
  type AssistantAttachment,
} from "../src/lib/assistantAttachments.ts";
import { endSpaceDrag, getActiveSpaceDrag, hasSpaceDrag, readSpaceDrag, startSpaceDrag } from "../src/lib/fileDrag.ts";
import {
  areSpacesSameDevice,
  combineSpacesIntoGroup,
  moveSpaceIntoGroup,
  removeSpaceFromGroup,
  resetSpaceGroupsForTest,
  spaceGroupsStore,
  spaceKeyDeviceId,
  spaceKeyDisplayName,
} from "../src/lib/spaceGroupsStore.ts";
import {
  canArmTaskScheduleWake,
  computeTaskTriggerAt,
  createTaskCard,
  evaluateDetailScheduleDraft,
  resolveRetypedWakePreference,
  taskBoardStore,
  updateTaskCard,
  validateCreateTaskSchedule,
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

  test("WKWebView capture-phase drop preserves activeSpaceDrag through target/bubble, rejects cross-host drags without ghost folders, and strips NUL machine IDs", async () => {
    resetSpaceGroupsForTest([]);

    // 1. Canonical NUL-separated spaceKey parsing never exposes machine IDs
    const kA1 = "32bfdcc1f909\u0000backend";
    const kA2 = "32bfdcc1f909\u0000release";
    const kB1 = "1b96cf2d0005\u0000sandbox";
    assert.equal(spaceKeyDeviceId(kA1), "32bfdcc1f909");
    assert.equal(spaceKeyDisplayName(kA1), "backend");
    assert.equal(areSpacesSameDevice(kA1, kA2), true);
    assert.equal(areSpacesSameDevice(kA1, kB1), false);

    // Same-host combine uses display names, zero machine IDs in group name
    const grpA = combineSpacesIntoGroup(kA1, kA2, spaceKeyDisplayName);
    assert.ok(grpA);
    assert.equal(grpA.name.includes("32bfdcc1f909"), false);
    assert.match(grpA.name, /release|backend/);

    // Cross-host combine & moveIntoGroup are rejected BEFORE mutating existing groups (zero ghost folders!)
    assert.equal(combineSpacesIntoGroup(kA1, kB1, spaceKeyDisplayName), null);
    assert.equal(moveSpaceIntoGroup(kB1, grpA.id, spaceKeyDisplayName), null);
    assert.equal(spaceGroupsStore.get().groups.length, 1);
    assert.deepEqual(spaceGroupsStore.get().groups[0]?.spaceKeys, [kA2, kA1]);

    // 2. Capture-phase window drop listener keeps fallback alive during synchronous target/bubble dispatch, then clears via microtask
    const listeners = new Map<string, Array<() => void>>();
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = { documentElement: { dataset: {} } };
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, fn: () => void, capture?: boolean) => {
        const key = `${type}:${capture ? "capture" : "bubble"}`;
        listeners.set(key, [...(listeners.get(key) ?? []), fn]);
      },
      getSelection: () => null,
    };
    try {
      const emptyEvent = {
        dataTransfer: { effectAllowed: "", setData: () => {}, types: [] as string[], getData: () => "" },
      } as unknown as React.DragEvent<HTMLElement>;
      startSpaceDrag(emptyEvent, kA1, grpA.id);
      // Simulate trusted browser `drop` dispatch: capture listener runs, then browser flushes microtask checkpoint
      // BEFORE target / React `#root` bubble `onDrop` executes!
      for (const fn of listeners.get("drop:capture") ?? []) fn();
      await new Promise((r) => queueMicrotask(() => r(undefined)));
      await Promise.resolve();
      // Even after microtask checkpoints flush, fallback MUST STILL be alive for target & React bubble onDrop!
      assert.equal(hasSpaceDrag(emptyEvent), true);
      assert.deepEqual(readSpaceDrag(emptyEvent), { spaceKey: kA1, fromGroupId: grpA.id });
      // Bubble-phase window drop clears synchronously after target/React bubble completes
      for (const fn of listeners.get("drop:bubble") ?? []) fn();
      assert.equal(hasSpaceDrag(emptyEvent), false);

      // Even if a target calls stopPropagation() (skipping window bubble drop), the post-dispatch macrotask cleans up!
      startSpaceDrag(emptyEvent, kA1, grpA.id);
      for (const fn of listeners.get("drop:capture") ?? []) fn();
      await new Promise((r) => queueMicrotask(() => r(undefined)));
      assert.equal(hasSpaceDrag(emptyEvent), true);
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(hasSpaceDrag(emptyEvent), false);

      // Cancellation via dragend clears immediately
      startSpaceDrag(emptyEvent, kA2, grpA.id);
      assert.equal(hasSpaceDrag(emptyEvent), true);
      for (const fn of listeners.get("dragend:bubble") ?? []) fn();
      assert.equal(hasSpaceDrag(emptyEvent), false);
    } finally {
      endSpaceDrag();
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    }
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
    assert.equal(isReferenceOnlyAttachment(fileAtt), false);
    assert.equal(isReferenceOnlyAttachment(txtAtt), false);
    assert.equal(isReferenceOnlyAttachment(imgAtt), true);

    const payload = buildAssistantMessageWithAttachments("帮我看看这几个东西", [fileAtt, txtAtt, imgAtt]);
    assert.match(payload, /帮我看看这几个东西/);
    assert.match(payload, /\/Users\/demo\/project\/README\.md/);
    assert.match(payload, /ERROR: connection refused on 7421/);
    assert.match(payload, /mockup\.png/);
    assert.match(payload, /仅本地预览\/文件名参考，当前文本通道未上传图片像素/);

    // Attachments without typed text still produce a clear non-empty message
    const attachOnly = buildAssistantMessageWithAttachments("", [fileAtt]);
    assert.match(attachOnly, /README\.md/);
  });

  test("resolveEffectiveDriverAgent keeps a missing explicit binding offline instead of silently routing to another online Agent", () => {
    const claudeAgent = { key: "mac/hc:claude-1", deviceId: "mac", localId: "claude-1", harness: "claude-code", title: "Claude Auth" } as Agent;
    const codexAgent = { key: "mac/hc:codex-1", deviceId: "mac", localId: "codex-1", harness: "codex", title: "Codex Worker" } as Agent;

    // Bound Codex is online -> resolves exact Codex
    assert.deepEqual(resolveEffectiveDriverAgent(codexAgent.key, [claudeAgent, codexAgent]), {
      agent: codexAgent,
      explicitBindingOffline: false,
    });
    // Bound Codex goes offline while Claude stays online -> MUST stay offline, NEVER fall through to claudeAgent!
    assert.deepEqual(resolveEffectiveDriverAgent(codexAgent.key, [claudeAgent]), {
      agent: null,
      explicitBindingOffline: true,
    });
    // Unbound (null/empty) may default to first online agent
    assert.deepEqual(resolveEffectiveDriverAgent(null, [claudeAgent]), {
      agent: claudeAgent,
      explicitBindingOffline: false,
    });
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
    // Undated backlog + scheduledTime never promises an automatic wake
    const backlogCard = createTaskCard({ title: "待排期不自动唤醒", dateKey: "backlog", scheduledTime: "09:30", triggerAssistant: true });
    assert.equal(backlogCard.triggerAssistant, undefined);
    assert.equal(backlogCard.triggerAt, undefined);
    // Moving a scheduled task into backlog disarms automatic wake
    const armed = createTaskCard({ title: "有日期定时", dateKey: "2026-12-14", scheduledTime: "09:30" });
    assert.equal(armed.triggerAssistant, true);
    const disarmed = updateTaskCard(armed.id, { dateKey: "backlog" });
    assert.equal(disarmed?.triggerAssistant, undefined);
    assert.equal(disarmed?.triggerAt, undefined);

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

    // Explicit triggerAssistant=false on scheduled create dialog MUST be preserved (never overridden by Boolean(rawSched))
    const explicitOffPlan = validateCreateTaskSchedule({
      dateKey: "2027-02-23",
      scheduledTime: "09:30",
      triggerAssistant: false,
      timeZone: "Asia/Shanghai",
    });
    assert.equal(explicitOffPlan.ok, true);
    if (explicitOffPlan.ok) {
      assert.equal(explicitOffPlan.triggerAssistant, false);
      const offCard = createTaskCard({
        title: "仅排期不唤醒",
        dateKey: explicitOffPlan.dateKey,
        scheduledTime: explicitOffPlan.scheduledTime,
        triggerAssistant: explicitOffPlan.triggerAssistant,
      });
      assert.equal(offCard.scheduledTime, "09:30");
      assert.equal(offCard.triggerAssistant, false);
      // Verify explicit false survives WorkspaceReplica export/rehydration (save & reload)
      const persisted = taskBoardStore.get().tasks.find((t) => t.id === offCard.id);
      assert.equal(persisted?.triggerAssistant, false);
      // Editing scheduledTime on an already-scheduled task keeps explicit false
      const editedOff = updateTaskCard(offCard.id, { scheduledTime: "10:15" });
      assert.equal(editedOff?.scheduledTime, "10:15");
      assert.equal(editedOff?.triggerAssistant, false);
      // Clearing scheduledTime removes stale triggerAssistant flag completely
      const clearedOff = updateTaskCard(offCard.id, { scheduledTime: "" });
      assert.equal(clearedOff?.scheduledTime, undefined);
      assert.equal(clearedOff?.triggerAt, undefined);
      assert.equal(clearedOff?.triggerAssistant, undefined);
    }

    // Empty time + wake checked MUST be rejected; switch armability is false on empty/invalid/backlog/DST-gap
    assert.equal(canArmTaskScheduleWake("2027-02-23", ""), false);
    assert.equal(canArmTaskScheduleWake("2027-02-23", "   "), false);
    assert.equal(canArmTaskScheduleWake("backlog", "09:30"), false);
    assert.equal(canArmTaskScheduleWake("2026-02-30", "09:30"), false);
    assert.equal(canArmTaskScheduleWake("2026-03-08", "02:30", "America/New_York"), false);
    assert.equal(canArmTaskScheduleWake("2027-02-23", "09:30", "Asia/Shanghai"), true);

    const emptyTimeChecked = validateCreateTaskSchedule({
      dateKey: "2027-02-23",
      scheduledTime: "",
      triggerAssistant: true,
    });
    assert.equal(emptyTimeChecked.ok, false);

    const invalidDatePlan = validateCreateTaskSchedule({
      dateKey: "2026-02-30",
      scheduledTime: "09:30",
      triggerAssistant: true,
    });
    assert.equal(invalidDatePlan.ok, false);

    // Normal ON still works
    const normalOnPlan = validateCreateTaskSchedule({
      dateKey: "2027-02-23",
      scheduledTime: "09:30",
      triggerAssistant: true,
      timeZone: "Asia/Shanghai",
    });
    assert.equal(normalOnPlan.ok, true);
    if (normalOnPlan.ok) {
      assert.equal(normalOnPlan.triggerAssistant, true);
    }

    // Detail draft validity: invalid draft (e.g. 28:67) immediately disables wake switch even if old 11:30 is still stored
    const invalidDetailDraft = evaluateDetailScheduleDraft({
      dateKey: "2027-02-23",
      draftTime: "28:67",
      triggerAssistant: true,
      timeZone: "Asia/Shanghai",
    });
    assert.equal(invalidDetailDraft.canArmWake, false);
    assert.equal(invalidDetailDraft.isInvalid, true);

    const dstGapDetailDraft = evaluateDetailScheduleDraft({
      dateKey: "2026-03-08",
      draftTime: "02:30",
      triggerAssistant: true,
      timeZone: "America/New_York",
    });
    assert.equal(dstGapDetailDraft.canArmWake, false);
    assert.equal(dstGapDetailDraft.isInvalid, true);

    const emptyDetailDraft = evaluateDetailScheduleDraft({
      dateKey: "2027-02-23",
      draftTime: "",
      triggerAssistant: false,
      timeZone: "Asia/Shanghai",
    });
    assert.equal(emptyDetailDraft.canArmWake, false);
    assert.equal(emptyDetailDraft.isInvalid, false);

    // Detail clear-and-retype: explicit OFF preserved across clearing time & retyping 14:00 in same dialog
    assert.equal(resolveRetypedWakePreference(false, undefined), false);
    assert.equal(resolveRetypedWakePreference(true, undefined), true);
    assert.equal(resolveRetypedWakePreference(null, false), false);
    assert.equal(resolveRetypedWakePreference(null, undefined), true);

    const offBeforeClear = createTaskCard({
      title: "详情清空重输保持关闭",
      dateKey: "2027-02-23",
      scheduledTime: "12:00",
      triggerAssistant: false,
    });
    assert.equal(offBeforeClear.triggerAssistant, false);
    const sessionPref: boolean | null =
      typeof offBeforeClear.triggerAssistant === "boolean" ? offBeforeClear.triggerAssistant : null;
    const afterClear = updateTaskCard(offBeforeClear.id, { scheduledTime: "" });
    assert.equal(afterClear?.scheduledTime, undefined);
    assert.equal(afterClear?.triggerAssistant, undefined);
    const afterRetype = updateTaskCard(offBeforeClear.id, {
      scheduledTime: "14:00",
      triggerAssistant: resolveRetypedWakePreference(sessionPref, afterClear?.triggerAssistant),
    });
    assert.equal(afterRetype?.scheduledTime, "14:00");
    assert.equal(afterRetype?.triggerAssistant, false);
  });

  test("the phone calendar opens in place and excludes completed reminders", async t => {
    await checkPhoneSources(t, async ({page,click,open}) => {
      await open("subscription");
      await page.evalJson("calendar()");
      await click(".ap-screen [data-testid=assistant-source-calendar] summary");
      const text=await page.evalJson('document.querySelector(".ap-screen [data-testid=assistant-source-calendar][open]").innerText');
      assert.match(text,/日历定时任务/);
      assert.match(text,/待提醒/);
      assert.doesNotMatch(text,/已完成提醒/);
    });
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

    // 2. Centered stage has zero permanent right-hand .v3-asst-rail, uses PocketModal sheets & minimal topbar controls
    assert.doesNotMatch(stage, /className="v3-asst-rail"/);
    assert.match(stage, /<PocketModal\b/);
    assert.match(stage, /TopbarBrowserButton/);
    assert.match(stage, /TopbarDevicesButton/);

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

    // 7. Create & Detail calendar wake switch never overrides explicit OFF and disables when time is missing/invalid
    const taskBoardView = readSrc("src/views/TaskBoardView.tsx");
    const taskDetailSchedule = readSrc("src/components/taskboard/TaskDetailScheduleCard.tsx");
    const taskDetailTx = readSrc("src/lib/taskDetailTransaction.ts");
    const detailCombined = `${taskBoardView}\n${taskDetailSchedule}\n${taskDetailTx}`;
    assert.doesNotMatch(taskBoardView, /newTriggerAssistant\s*\|\|\s*Boolean\(rawSched\)/);
    assert.match(taskBoardView, /disabled=\{!canArmNewWake\}/);
    assert.match(detailCombined, /disabled=\{!canArmDetailWake\}/);
    assert.match(detailCombined, /evaluateDetailScheduleDraft/);
    assert.match(detailCombined, /resolveRetypedWakePreference/);
  });
});
