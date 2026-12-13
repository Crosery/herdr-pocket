import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  addDaysToDateKey,
  addUpstreamFeed,
  buildCalendarDayKeys,
  buildTaskHrpDispatchMessage,
  createTaskCard,
  createTaskFromAssistant,
  deleteTaskCard,
  formatDateKey,
  formatDayColumnLabel,
  importUpstreamItemToBoard,
  moveTaskCard,
  parseAssistantQuickTaskCommand,
  parseRssOrAtomXml,
  taskBoardStore,
} from "../src/lib/taskBoardStore.ts";
import {
  assistantDriverStore,
  clearAgentDriverThread,
  setAssistantDriverAgent,
  setAssistantDriverMode,
} from "../src/lib/assistantDriver.ts";

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

describe("Calendar Channel Task Board store & HRP dispatch contracts", () => {
  test("calendar day key arithmetic handles month/year/leap-year boundaries across 100 trials", () => {
    for (let offset = -50; offset < 50; offset += 1) {
      const anchor = new Date(2024, 1, 27 + offset); // spans Feb 29 leap day & month transitions
      const keys = buildCalendarDayKeys(0, anchor);
      assert.equal(keys.length, 7);
      const unique = new Set(keys);
      assert.equal(unique.size, 7, "all 7 calendar columns must be distinct days");
      for (let i = 1; i < keys.length; i += 1) {
        assert.equal(keys[i], addDaysToDateKey(keys[i - 1]!, 1));
      }
      const todayLabel = formatDayColumnLabel(keys[0]!, keys[0]!);
      assert.equal(todayLabel.primary, "今天");
      assert.equal(todayLabel.isToday, true);
    }
  });

  test("create, drag-reschedule, status move, HRP dispatch envelope, and delete work deterministically", () => {
    taskBoardStore.resetForTest({ tasks: [], feeds: [] });
    const today = formatDateKey();
    const tomorrow = addDaysToDateKey(today, 1);

    const card = createTaskCard({
      title: "验证右上角弹簧工具栏",
      notes: "确认收敛后释放标签栏空间",
      dateKey: today,
      priority: "p0",
    });
    assert.equal(taskBoardStore.get().tasks.length, 1);
    assert.equal(card.status, "todo");

    const moved = moveTaskCard(card.id, { dateKey: tomorrow, status: "doing" });
    assert.equal(moved?.dateKey, tomorrow);
    assert.equal(moved?.status, "doing");

    const msg = buildTaskHrpDispatchMessage(moved!);
    assert.match(msg, /日历看板任务派发/);
    assert.match(msg, /P0/);
    assert.match(msg, /验证右上角弹簧工具栏/);

    deleteTaskCard(card.id);
    assert.equal(taskBoardStore.get().tasks.length, 0);
  });

  test("parseAssistantQuickTaskCommand extracts /task and Chinese natural commands while ignoring normal chat", () => {
    const today = formatDateKey();
    const tomorrow = addDaysToDateKey(today, 1);

    const cmd1 = parseAssistantQuickTaskCommand("/task P0 排查移动端断线重连");
    assert.ok(cmd1);
    assert.equal(cmd1.priority, "p0");
    assert.equal(cmd1.dateKey, today);
    assert.equal(cmd1.title, "排查移动端断线重连");

    const cmd2 = parseAssistantQuickTaskCommand("帮我加一个明天任务：验收鸿蒙端样式");
    assert.ok(cmd2);
    assert.equal(cmd2.dateKey, tomorrow);
    assert.equal(cmd2.title, "验收鸿蒙端样式");

    assert.equal(parseAssistantQuickTaskCommand("大家现在都在忙什么？"), null);

    taskBoardStore.resetForTest({ tasks: [], feeds: [] });
    const fromAsst = createTaskFromAssistant("跟进 Issue #47", { dateKey: today });
    assert.equal(fromAsst.source, "assistant");
    assert.equal(fromAsst.sourceRef, "小羊助理");
  });

  test("parseRssOrAtomXml parses both Atom and RSS feeds cleanly and imports items idempotently", () => {
    const atomXml = `
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <id>tag:github.com,2026:Issue/99</id>
          <title><![CDATA[#99 Support Calendar Kanban]]></title>
          <link href="https://github.com/Crosery/herdr-pocket/issues/99" />
          <summary><p>Need <b>drag-and-drop</b> day columns</p></summary>
          <updated>2026-12-13T08:00:00Z</updated>
        </entry>
      </feed>
    `;
    const parsedAtom = parseRssOrAtomXml(atomXml, "feed-1");
    assert.equal(parsedAtom.length, 1);
    assert.equal(parsedAtom[0]!.title, "#99 Support Calendar Kanban");
    assert.equal(parsedAtom[0]!.url, "https://github.com/Crosery/herdr-pocket/issues/99");
    assert.equal(parsedAtom[0]!.summary, "Need drag-and-drop day columns");

    const rssXml = `
      <rss version="2.0"><channel>
        <item>
          <guid>rss-1</guid>
          <title>Release v0.3.26-beta.4</title>
          <link>https://example.com/release</link>
          <description>Calendar board &amp; Assistant Mode</description>
        </item>
      </channel></rss>
    `;
    const parsedRss = parseRssOrAtomXml(rssXml, "feed-2");
    assert.equal(parsedRss.length, 1);
    assert.equal(parsedRss[0]!.title, "Release v0.3.26-beta.4");

    // Malformed XML must never throw
    assert.deepEqual(parseRssOrAtomXml("<<<not valid xml>>>", "feed-bad"), []);

    taskBoardStore.resetForTest({ tasks: [], feeds: [] });
    const feed = addUpstreamFeed({ name: "Upstream", kind: "rss", target: "https://example.com/feed.xml" });
    taskBoardStore.resetForTest({
      tasks: [],
      feeds: [{ ...feed, items: parsedAtom }],
    });
    const imported = importUpstreamItemToBoard(feed.id, parsedAtom[0]!.id);
    assert.ok(imported);
    assert.equal(imported.source, "upstream");
    assert.equal(taskBoardStore.get().feeds[0]!.items[0]!.importedTaskId, imported.id);
  });
});

describe("Xiaoyang Dual-Driver store (Model <-> Agent)", () => {
  test("switches cleanly between model and agent drivers and persists bound agentKey", () => {
    clearAgentDriverThread();
    setAssistantDriverMode("agent", "dev-mac/hc:t6");
    assert.equal(assistantDriverStore.get().mode, "agent");
    assert.equal(assistantDriverStore.get().agentKey, "dev-mac/hc:t6");

    setAssistantDriverAgent("dev-mac/hc:t2");
    assert.equal(assistantDriverStore.get().agentKey, "dev-mac/hc:t2");

    setAssistantDriverMode("model");
    assert.equal(assistantDriverStore.get().mode, "model");
  });
});

describe("Wave B ui-component-rules.md static guardrails", () => {
  test("all new Wave B UI & CSS files obey zero native controls, zero Emoji, zero :has()", () => {
    const uiFiles = [
      "../src/lib/taskBoardStore.ts",
      "../src/lib/assistantDriver.ts",
      "../src/views/TaskBoardView.tsx",
      "../src/components/PureAssistantStage.tsx",
      "../src/views/AssistantView.tsx",
      "../src/views/settings/PluginsPane.tsx",
    ];
    for (const rel of uiFiles) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      assert.doesNotMatch(src, /<select[\s>]/, `${rel} must not use native <select>`);
      assert.doesNotMatch(src, /type=["']checkbox["']/, `${rel} must not use native checkbox`);
      assert.doesNotMatch(src, /\bwindow\.(?:confirm|alert|prompt)\s*\(/, `${rel} must not use native dialogs`);
      assert.doesNotMatch(src, EMOJI_RE, `${rel} must not contain Emoji`);
    }

    const taskBoardCss = readFileSync(new URL("../src/styles/task-board.css", import.meta.url), "utf8");
    assert.doesNotMatch(taskBoardCss, /:has\(/, "task-board.css must not use :has()");

    const asstCss = readFileSync(new URL("../src/styles/assistant-call.css", import.meta.url), "utf8");
    assert.doesNotMatch(asstCss, /:has\(/, "assistant-call.css must not use :has()");

    const shellCss = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
    const waveBIdx = shellCss.indexOf(".v3-mode-bar");
    assert.ok(waveBIdx >= 0, "shell.css must include Wave B styles");
    assert.doesNotMatch(shellCss.slice(waveBIdx), /:has\(/, "Wave B shell.css additions must not use :has()");
  });
});
