import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const DESKTOP_SRC = resolve(import.meta.dirname, "../src");
const MOBILE_SRC = resolve(import.meta.dirname, "../../mobile/src");

function readDesktop(rel: string): string {
  return readFileSync(resolve(DESKTOP_SRC, rel), "utf8");
}

function readMobile(rel: string): string {
  return readFileSync(resolve(MOBILE_SRC, rel), "utf8");
}

describe("v0.3.34 seamless dormant session UX & zero top-bar manual recovery button", () => {
  it("completely removes manual recovery buttons from ShellWork top-right bar (.v3-tabs-right)", () => {
    const shellWork = readDesktop("shell/ShellWork.tsx");
    const rightStart = shellWork.indexOf('<div className="v3-tabs-right"');
    assert.ok(rightStart > 0, "Expected .v3-tabs-right topbar container");
    const toolboxStart = shellWork.indexOf("{toolboxExpandedBar ?", rightStart);
    assert.ok(toolboxStart > rightStart, "Expected toolboxExpandedBar after .v3-tabs-right");
    const topRightSegment = shellWork.slice(rightStart, toolboxStart);

    assert.doesNotMatch(topRightSegment, /openRecoveryModal/, "Top-right bar must never open manual recovery modal");
    assert.doesNotMatch(topRightSegment, /is-restore-alert/, "Top-right bar must never render recovery alert pill");
    assert.doesNotMatch(topRightSegment, /恢复中断|自动恢复中|查看历史会话归档|恢复\s*\{/, "Top-right bar must never render manual recovery labels");
    assert.doesNotMatch(topRightSegment, /RotateCcw/, "Top-right bar must not render standalone recovery icon button");
  });

  it("projects dormant sessions natively in ShellSidebar without a separate grey recovery strip", () => {
    const sidebar = readDesktop("shell/ShellSidebar.tsx");
    assert.match(sidebar, /data-agent-key=\{agent\.key\}/);
    assert.match(sidebar, /data-dormant=\{agentDormant \? "true" : "false"\}/);
    assert.doesNotMatch(sidebar, /休眠会话\s*·\s*点进即恢复/);
  });

  it("auto-wakes dormant agents seamlessly via single-flight session.wake on both Desktop and Mobile without disabling chat", () => {
    const agentsView = readDesktop("views/AgentsView.tsx");
    assert.match(agentsView, /"session\.wake"/);
    assert.match(agentsView, /reason:\s*"activate"/);
    assert.match(agentsView, /data-testid="agent-dormant-waking"/);
    assert.match(agentsView, /!isDormantAgent && Boolean\(\(agent as Agent & \{ exitedToShell\?: boolean \}\)\.exitedToShell\)/);

    const mobileChat = readMobile("components/chat.tsx");
    assert.match(mobileChat, /"session\.wake"/);
    assert.match(mobileChat, /reason:\s*"activate"/);
    assert.match(mobileChat, /!isDormantAgent && Boolean\(\(agent as Agent & \{ exitedToShell\?: boolean \}\)\.exitedToShell\)/);
  });

  it("ships a dormant demo agent with history and live session.wake transition in demo mock", () => {
    const desktopMock = readDesktop("lib/mock.ts");
    assert.match(desktopMock, /dormant:\s*true,\s*dormantReason:\s*"reboot"/);
    assert.match(desktopMock, /"session\.wake"/);

    const mobileMock = readMobile("lib/mock.ts");
    assert.match(mobileMock, /case "session\.wake"/);
  });

  it("forces Chat UI mode on dormant open so conversation history & composer stay active after wake", () => {
    const sidebar = readDesktop("shell/ShellSidebar.tsx");
    assert.match(sidebar, /dormantChatMode\s*=\s*isDormant && !a\.isShell \? "chat" : undefined/);
    assert.match(sidebar, /openAgentTab\(a\.key,\s*dormantChatMode\)/);

    const agentsView = readDesktop("views/AgentsView.tsx");
    assert.match(agentsView, /dormantChatSelectedForRef/);
    assert.match(agentsView, /setTab\("chat"\);\s*onModeChange\?\.\("chat"\);/);

    const agentInfo = readDesktop("shell/agentInfo.ts");
    assert.match(agentInfo, /\(!agent\.dormant && agent\.exitedToShell\)/);
  });

  it("hosts on-demand centered modals without right drawer clutter and preserves return-to-assistant breadcrumb from tasks", () => {
    const stage = readDesktop("components/PureAssistantStage.tsx");
    assert.match(stage, /useState<CenteredModalKind>\(null\)/);
    assert.match(stage, /<PocketModal\b/);
    assert.match(stage, /returnToAssistantFromAgent:\s*"tasks"/);
    assert.match(stage, /data-testid="assistant-open-tasks-btn"/);
    assert.doesNotMatch(stage, /v3-asst-profile-name|AssistantDotCompanionCard/, "Removed right card and redundant top-right status text must stay absent");

    const shellStore = readDesktop("shell/shellStore.ts");
    assert.match(shellStore, /workbenchMode === "assistant" \? "tasks" : s\.returnToAssistantFromAgent/);
  });
});
