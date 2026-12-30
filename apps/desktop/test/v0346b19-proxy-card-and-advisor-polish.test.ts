/**
 * Permanent behavioral & security regression suite for the conversational Proxy Note
 * & flat Read-Only Advisor polish (`AssistantProjectProxyCard`, `ProjectOverviewStrip`,
 * `AdvisorConsultCard`, `proxyCardState.ts`):
 *
 * 1. Pure state & draft-safety invariants (0/6 never promoted by unsubmitted edits,
 *    hidden/canceled dirty drafts blocked from `全采纳`, sparse edits survive server v1->v2
 *    refreshes without stale overwrite, Advisor adoption never overwrites user draft,
 *    cross-item/owner response fencing, zero-count omission, single active panel).
 * 2. Real compiled SSR checks across all 3 surfaces: Main Chat (`ProjectOverviewStrip`),
 *    Historical Receipt (`AssistantInlineProjectProxyReceipt`), and Right Rail (`BotSidePanel`).
 * 3. Real Vite + Headless Chromium CDP interactive behavior checks (single active surface,
 *    0/6 & 6/6 dirty-draft safety, Advisor adoption without overwrite or auto-approve,
 *    in-place `更多` Escape focus return with 0 writes, cross-item late Advisor response fence,
 *    and narrow 420px / 1.6x zero horizontal overflow).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import {
  ADVISOR_COLUMN_LABELS,
  ADVISOR_READ_ONLY_BADGE_LABEL,
  ADVISOR_TABLE_COLUMNS,
  PROTOCOL_VERSION,
  containsTimeEstimate,
  formatProjectProxyMarker,
  type AdvisorRecommendationTable,
  type ProjectAlignmentSpec,
  type ProjectBotOverviewSnapshot,
  type ProjectBotRecord,
  type ProjectItemRecord,
} from "@herdr-pocket/protocol";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_proxy_react_dom.mjs", import.meta.url).href;
const VIRTUAL_RADIX_DIALOG_URL = new URL("./__virtual_proxy_radix_dialog.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) return { url: `virtual-proxy-xterm:${specifier}`, shortCircuit: true };
    if (specifier === "monaco-editor" || specifier.startsWith("monaco-editor/")) {
      return { url: `virtual-proxy-monaco:${specifier}`, shortCircuit: true };
    }
    if (specifier === "react-dom" && context.parentURL?.includes("/src/")) {
      return { url: VIRTUAL_REACT_DOM_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-dialog") {
      return { url: VIRTUAL_RADIX_DIALOG_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-portal") {
      return { url: "virtual-proxy-radix-portal:", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_REACT_DOM_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: 'import * as RD from "react-dom"; export * from "react-dom"; export const createPortal = (node) => node; export default { ...RD, createPortal };',
      };
    }
    if (url === VIRTUAL_RADIX_DIALOG_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import React from "react";
          const Ctx = React.createContext(false);
          export const Root = ({ open, children }) => React.createElement(Ctx.Provider, { value: Boolean(open) }, children);
          export const Portal = ({ children }) => React.useContext(Ctx) ? React.createElement(React.Fragment, null, children) : null;
          export const Overlay = ({ children, ...p }) => React.createElement("div", p, children);
          export const Content = ({ children, onOpenAutoFocus, onPointerDownOutside, onInteractOutside, onFocusOutside, ...p }) => React.createElement("div", { role: "dialog", ...p }, children);
          export const Title = ({ children, ...p }) => React.createElement("h2", p, children);
          export const Description = ({ children, ...p }) => React.createElement("p", p, children);
          export const Close = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
          export const Trigger = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
        `,
      };
    }
    if (url === "virtual-proxy-radix-portal:") {
      return { format: "module", shortCircuit: true, source: "export const Portal = ({ children }) => children; export const Root = Portal; export default { Portal, Root };" };
    }
    if (url.startsWith("virtual-proxy-xterm:")) return { format: "module", shortCircuit: true, source: "export class Terminal {} export default {};" };
    if (url.startsWith("virtual-proxy-monaco:")) return { format: "module", shortCircuit: true, source: "export default {}; export const editor = {};" };
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) return { format: "module", shortCircuit: true, source: "export default '';" };
    if (url.endsWith(".tsx")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const {
  buildEffectiveDraftAlignment,
  buildNonZeroProjectStats,
  canAcceptServerSnapshotDirectly,
  computeSingleCardPinnedScrollTop,
  isDraftDirty,
  isProxyItemDecisionMutable,
  isProxyResponseStillCurrent,
  mergeAdvisorAdoptionIntoDraft,
  resolveProxyDecisionMode,
  splitProxyAlignmentFields,
  toggleProxyPanel,
  updateDraftFieldEdit,
} = await import("../src/lib/proxyCardState.ts");
const { AdvisorConsultCard } = await import("../src/components/AdvisorConsultCard.tsx");
const {
  AssistantInlineProjectProxyReceipt,
  AssistantProjectProxyCard,
} = await import("../src/components/AssistantProjectProxyCard.tsx");
const { ProjectOverviewStrip } = await import("../src/components/ProjectBotDrawer.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { assistantStore } = await import("../src/lib/assistant.ts");
const { projectBotStore } = await import("../src/lib/projectBotClient.ts");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 25_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;

const FULL_SPEC: ProjectAlignmentSpec = {
  goal: "统一错误映射与降级提示",
  users: "桌面端与移动端用户",
  happyPath: "失败时保留草稿并给出清晰重试路径",
  constraints: "不改动受保护旧测，保持现有协议向后兼容",
  acceptance: "明暗双主题与断点全量实测通过",
  outOfScope: "不修改现有设置页外框与导航结构",
};

function makeBot(id: string, name: string, color = "#E11D48"): ProjectBotRecord {
  const now = Date.now();
  return {
    projectId: id,
    name,
    repoPath: `/workspace/${id}`,
    spaceName: id,
    deviceId: "host-1",
    avatarId: "bunny-pm",
    roleKind: "project",
    color,
    soulSummary: `${name}推进`,
    specialty: "需求对齐与验收",
    memorySummary: "",
    secretGrants: [],
    advisorEnabled: true,
    createdAt: now - 50_000,
    updatedAt: now - 10_000,
  };
}

function makeItem(
  projectId: string,
  itemId: string,
  alignment: Partial<ProjectAlignmentSpec>,
  status: ProjectItemRecord["status"] = "needs_you",
  title = "确认网关路由与熔断边界方案",
): ProjectItemRecord {
  const now = Date.now();
  return {
    itemId,
    projectId,
    title,
    summary: "请核对边界要点后拍板推进执行",
    status,
    cardKind: "pm_alignment",
    alignment,
    replies: [],
    premiseAttackCount: 0,
    sameErrorFailureCount: 0,
    reviewRounds: 1,
    createdAt: now - 30_000,
    updatedAt: now - 5_000,
  };
}

function makeAdvisorTable(preferred = "方案 A：最小增量闭环"): AdvisorRecommendationTable {
  return {
    columns: [...ADVISOR_TABLE_COLUMNS],
    readOnly: true,
    badgeLabel: ADVISOR_READ_ONLY_BADGE_LABEL,
    trigger: "pm_tradeoff",
    preferredOption: preferred,
    plainLanguageSummary: "建议优先采用方案 A，风险可控且与现有受保护协议完全兼容。",
    tokenEstimate: 110,
    rows: [
      {
        option: preferred,
        pros: "回归面小、验证快",
        cons: "需按协议分步推进",
        blastRadiusAndComplexity: "仅影响本项目隔离库，复杂度低",
        conditionalRecommendation: "多项目并行时强烈推荐",
      },
      {
        option: "方案 B：全量重构",
        pros: "一次重写旧接口",
        cons: "联调与回归风险高",
        blastRadiusAndComplexity: "影响全局对话流，排查成本高",
        conditionalRecommendation: "仅适合大版本窗口",
      },
    ],
  };
}

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  );
  const pwDir = path.join(os.homedir(), "Library/Caches/ms-playwright");
  if (fs.existsSync(pwDir)) {
    for (const d of fs.readdirSync(pwDir).filter((x) => x.startsWith("chromium-")).sort().reverse()) {
      candidates.push(
        path.join(pwDir, d, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        path.join(pwDir, d, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
      );
    }
  }
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to resolve ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function sendWsText(socket: net.Socket, obj: unknown): void {
  if (socket.destroyed || !socket.writable) return;
  const data = Buffer.from(JSON.stringify(obj), "utf8");
  const header = data.length < 126
    ? Buffer.from([0x81, data.length])
    : Buffer.from([0x81, 126, (data.length >> 8) & 255, data.length & 255]);
  try { socket.write(Buffer.concat([header, data])); } catch { /* ignore */ }
}

describe("v0.3.46-beta.19 Proxy Note & Flat Advisor Polish", () => {
  test("1. Pure state & draft-safety invariants enforce server-only direct accept, non-overwriting adoption, and response fencing", () => {
    // 0/6 server snapshot with complete unsubmitted draft edits MUST NOT pass direct accept
    const checkZero = canAcceptServerSnapshotDirectly({}, { ...FULL_SPEC }, "");
    assert.deepEqual(checkZero, { ok: false, reason: "incomplete_server_spec" });

    // 6/6 server snapshot with hidden/canceled draft edits MUST block direct accept
    const dirtyEdits = updateDraftFieldEdit(FULL_SPEC, {}, "constraints", "暗改后的未提交约束");
    assert.equal(isDraftDirty(FULL_SPEC, dirtyEdits, ""), true);
    assert.deepEqual(canAcceptServerSnapshotDirectly(FULL_SPEC, dirtyEdits, ""), {
      ok: false,
      reason: "dirty_unsubmitted_draft",
    });

    // Reverting the edited field back to exact server value clears dirty state cleanly
    const revertedEdits = updateDraftFieldEdit(FULL_SPEC, dirtyEdits, "constraints", FULL_SPEC.constraints);
    assert.equal(isDraftDirty(FULL_SPEC, revertedEdits, ""), false);
    assert.deepEqual(canAcceptServerSnapshotDirectly(FULL_SPEC, revertedEdits, ""), { ok: true });

    // Controlled input preserves trailing space while typing ("Run tests" + " " + "now" -> "Run tests now")
    const baseSpec: Partial<ProjectAlignmentSpec> = { ...FULL_SPEC, goal: "Run tests" };
    const afterSpace = updateDraftFieldEdit(baseSpec, {}, "goal", "Run tests ");
    assert.equal(afterSpace.goal, "Run tests ", "controlled edit must keep raw trailing space");
    assert.equal(isDraftDirty(baseSpec, afterSpace, ""), false, "dirty check still trims whitespace");
    const afterWord = updateDraftFieldEdit(baseSpec, afterSpace, "goal", "Run tests now");
    assert.equal(afterWord.goal, "Run tests now");
    assert.equal(isDraftDirty(baseSpec, afterWord, ""), true);

    // Decision mutability contract matches Relay status rules
    assert.equal(resolveProxyDecisionMode("needs_you"), "mutable");
    assert.equal(isProxyItemDecisionMutable("needs_you"), true);
    assert.equal(resolveProxyDecisionMode("working"), "working_readonly");
    assert.equal(isProxyItemDecisionMutable("working"), false);
    assert.equal(resolveProxyDecisionMode("done"), "terminal_readonly");
    assert.equal(resolveProxyDecisionMode("canceled"), "terminal_readonly");
    assert.equal(isProxyItemDecisionMutable("done"), false);
    assert.equal(isProxyItemDecisionMutable("canceled"), false);

    // Reply text alone also marks dirty and blocks silent direct accept
    assert.deepEqual(canAcceptServerSnapshotDirectly(FULL_SPEC, {}, "先等灰度结果"), {
      ok: false,
      reason: "dirty_unsubmitted_draft",
    });

    // Server refresh v1 -> v2 while user edited only `constraints` keeps fresh v2 `goal` intact
    const serverV2: ProjectAlignmentSpec = { ...FULL_SPEC, goal: "服务器刷新后的新目标 v2" };
    const effectiveAfterV2 = buildEffectiveDraftAlignment(serverV2, dirtyEdits);
    assert.equal(effectiveAfterV2.goal, "服务器刷新后的新目标 v2");
    assert.equal(effectiveAfterV2.constraints, "暗改后的未提交约束");
    assert.deepEqual(canAcceptServerSnapshotDirectly(serverV2, dirtyEdits, ""), {
      ok: false,
      reason: "dirty_unsubmitted_draft",
    });

    // Advisor adoption appends cleanly without overwriting user's existing draft text and is idempotent
    assert.equal(mergeAdvisorAdoptionIntoDraft("", "方案 A：最小增量闭环"), "采纳顾问倾向方案：方案 A：最小增量闭环");
    const preserved = mergeAdvisorAdoptionIntoDraft("请先保留旧监控开关", "方案 A：最小增量闭环");
    assert.equal(preserved, "请先保留旧监控开关\n采纳顾问倾向方案：方案 A：最小增量闭环");
    assert.equal(mergeAdvisorAdoptionIntoDraft(preserved, "方案 A：最小增量闭环"), preserved);

    // Key facts & extra fields have zero overlap; missing outOfScope always tracked
    const fullSplit = splitProxyAlignmentFields(FULL_SPEC);
    assert.deepEqual(fullSplit.keyFacts.map((f) => f.field), ["goal", "constraints", "outOfScope"]);
    assert.deepEqual(fullSplit.extraFields.map((f) => f.field), ["users", "happyPath", "acceptance"]);
    assert.deepEqual(fullSplit.missingFields, []);

    const partialSplit = splitProxyAlignmentFields({ goal: FULL_SPEC.goal, users: FULL_SPEC.users });
    assert.deepEqual(partialSplit.keyFacts.map((f) => f.field), ["goal"]);
    assert.deepEqual(partialSplit.extraFields.map((f) => f.field), ["users"]);
    assert.ok(partialSplit.missingFields.includes("outOfScope"));

    // Single active surface exclusivity
    assert.equal(toggleProxyPanel("none", "details"), "details");
    assert.equal(toggleProxyPanel("details", "advisor"), "advisor");
    assert.equal(toggleProxyPanel("advisor", "reply"), "reply");
    assert.equal(toggleProxyPanel("reply", "reply"), "none");

    // Cross-item / cross-owner / stale-epoch response fencing
    assert.equal(isProxyResponseStillCurrent("p1:i1", "p1:i1", 3, 3), true);
    assert.equal(isProxyResponseStillCurrent("p1:i1", "p1:i2", 3, 3), false);
    assert.equal(isProxyResponseStillCurrent("p1:i1", "p2:i1", 3, 3), false);
    assert.equal(isProxyResponseStillCurrent("p1:i1", "p1:i1", 2, 3), false);

    // Non-zero-only stats formatter never emits zero counters like `已完成 0`
    assert.deepEqual(
      buildNonZeroProjectStats({ needs_you: 1, blocked: 0, working: 1, ready_to_ship: 0, done: 0, archived: 0 }).map((s) => s.label),
      ["需要你 1", "工作中 1"],
    );
    assert.deepEqual(
      buildNonZeroProjectStats({ needs_you: 2, blocked: 0, working: 0, ready_to_ship: 0, done: 3, archived: 0 }).map((s) => s.label),
      ["需要你 2", "已完成 3"],
    );

    // Smart bottom framing backs off from empty composer clearance so single pending card stays below 28px fade mask
    const framed = computeSingleCardPinnedScrollTop({
      scrollTop: 120,
      scrollHeight: 450,
      clientHeight: 330,
      scrollerTop: 180,
      cardTop: 154,
      cardHeight: 225,
    });
    assert.equal(framed, 64, "backs off scrollTop so card top lands at scrollerTop + 30 instead of clipping behind fade mask");

    // When the card already fits cleanly below the fade mask at maxScrollTop, keep full bottom pin
    const alreadySafe = computeSingleCardPinnedScrollTop({
      scrollTop: 0,
      scrollHeight: 900,
      clientHeight: 600,
      scrollerTop: 100,
      cardTop: 500,
      cardHeight: 220,
    });
    assert.equal(alreadySafe, 300);
  });

  test("2. Compiled SSR surfaces: single-pending zero double header, multi-pending attribution, 0/6 & partial states, history receipt, right rail, and flat Advisor", () => {
    const prevOverview = projectBotStore.get().overview;
    const prevItemsByProject = projectBotStore.get().itemsByProject;
    const prevAsst = assistantStore.get();
    try {
      const botA = makeBot("proj-gateway", "网关推进");
      const botB = makeBot("proj-search", "检索优化", "#2563EB");
      const itemA = makeItem(botA.projectId, "item-gw-1", FULL_SPEC, "needs_you");
      const itemB = makeItem(botB.projectId, "item-sr-1", { goal: "优化召回排序" }, "needs_you", "确认检索排序权重边界");
      const histItem = makeItem(botA.projectId, "item-hist-1", FULL_SPEC, "working", "历史已拍板事项");

      // A) Single pending in Main Chat ProjectOverviewStrip
      assistantStore.set({ ...prevAsst, items: [] });
      const singleOverview: ProjectBotOverviewSnapshot = {
        generatedAt: Date.now(),
        llmCalls: 0,
        activeProjectId: botA.projectId,
        totalProjects: 1,
        totals: { needs_you: 1, blocked: 0, working: 1, ready_to_ship: 0, done: 0, archived: 0 },
        projects: [{
          bot: botA,
          counts: { needs_you: 1, blocked: 0, working: 1, ready_to_ship: 0, done: 0, archived: 0 },
          totalItems: 2,
          latestNeedsYouItem: itemA,
          latestUpdatedAt: itemA.updatedAt,
        }],
      };
      projectBotStore.set({ ...projectBotStore.get(), overview: singleOverview, itemsByProject: { [botA.projectId]: [itemA, histItem] } });
      const singleHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(ProjectOverviewStrip)));
      assert.equal((singleHtml.match(/网关推进/g) || []).length, 1, "single pending note must not duplicate project name");
      assert.ok(singleHtml.includes("需要你 1"));
      assert.ok(singleHtml.includes("工作中 1"));
      assert.ok(!singleHtml.includes("已完成 0"), "zero done count must not render");
      assert.ok(singleHtml.includes('data-testid="overview-project-chip-proj-gateway"'));
      assert.ok(singleHtml.includes('data-active-project="true"'));
      assert.ok(singleHtml.includes('data-testid="overview-manage-project-bots-btn"'));
      assert.ok(singleHtml.includes(FULL_SPEC.goal));
      assert.ok(singleHtml.includes(FULL_SPEC.constraints));
      assert.ok(singleHtml.includes(FULL_SPEC.outOfScope));
      assert.ok(singleHtml.includes("方案确认进度：6/6"));
      assert.ok(singleHtml.includes("查看其余 3 项"));
      assert.ok(!singleHtml.includes(FULL_SPEC.happyPath), "extra fields must stay collapsed by default");
      assert.ok(singleHtml.includes("全采纳"));
      assert.ok(singleHtml.includes("自定义回复"));
      assert.ok(singleHtml.includes("请顾问对比"));
      assert.ok(singleHtml.includes('data-testid="proxy-more-actions-btn"'));
      assert.ok(!singleHtml.includes('data-testid="proxy-more-actions-tray"'), "secondary actions stay folded inside 更多 until opened");

      // B) Multi pending: aggregate header + per-card individual attribution (no single-project mislabel)
      const multiOverview: ProjectBotOverviewSnapshot = {
        generatedAt: Date.now(),
        llmCalls: 0,
        activeProjectId: botA.projectId,
        totalProjects: 2,
        totals: { needs_you: 2, blocked: 0, working: 1, ready_to_ship: 0, done: 0, archived: 0 },
        projects: [
          {
            bot: botA,
            counts: { needs_you: 1, blocked: 0, working: 1, ready_to_ship: 0, done: 0, archived: 0 },
            totalItems: 2,
            latestNeedsYouItem: itemA,
            latestUpdatedAt: itemA.updatedAt,
          },
          {
            bot: botB,
            counts: { needs_you: 1, blocked: 0, working: 0, ready_to_ship: 0, done: 0, archived: 0 },
            totalItems: 1,
            latestNeedsYouItem: itemB,
            latestUpdatedAt: itemB.updatedAt,
          },
        ],
      };
      projectBotStore.set({ ...projectBotStore.get(), overview: multiOverview });
      const multiHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(ProjectOverviewStrip)));
      assert.equal((multiHtml.match(/网关推进/g) || []).length, 1);
      assert.equal((multiHtml.match(/检索优化/g) || []).length, 1);
      assert.ok(multiHtml.includes('data-testid="overview-project-chip-proj-gateway" data-active-project="true"'));
      assert.ok(multiHtml.includes('data-testid="overview-project-chip-proj-search" data-active-project="false"'));
      assert.ok(multiHtml.includes("方案确认进度：1/6"));
      assert.ok(multiHtml.includes("不做范围（必填边界）"));

      // C) Incomplete 0/6 card: honest progress + 补充要点 only (zero 全采纳)
      const zeroCardHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(AssistantProjectProxyCard, {
          bot: botA,
          item: makeItem(botA.projectId, "item-zero", {}, "needs_you"),
        })),
      );
      assert.ok(zeroCardHtml.includes('data-alignment-complete="false"'));
      assert.ok(zeroCardHtml.includes("方案确认进度：0/6"));
      assert.ok(zeroCardHtml.includes("不做范围（必填边界）"));
      assert.ok(zeroCardHtml.includes("补充要点"));
      assert.ok(!zeroCardHtml.includes("全采纳"));

      // D) Standalone historical pbproxy receipt (collapsed by default when status === working)
      const histHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(AssistantInlineProjectProxyReceipt, {
          incidentKey: formatProjectProxyMarker(botA.projectId, histItem.itemId),
        })),
      );
      assert.ok(histHtml.includes('data-testid="assistant-project-proxy-card"'));
      assert.ok(histHtml.includes('data-testid="proxy-card-collapse-btn"'));
      assert.ok(histHtml.includes("历史已拍板事项"));
      assert.ok(!histHtml.includes('data-testid="proxy-accept-all-btn"'), "working history receipt stays collapsed by default");

      // E) Right-rail standalone card (no stripHeader -> clean per-card attribution, no duplicate 管理)
      const railHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(AssistantProjectProxyCard, { bot: botA, item: itemA })),
      );
      assert.ok(railHtml.includes("网关推进"));
      assert.ok(!railHtml.includes('data-testid="overview-manage-project-bots-btn"'));

      // E2) Expanded working card disables 已采纳执行中; done & canceled omit 全采纳 completely
      const expandedWorkingHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(AssistantProjectProxyCard, { bot: botA, item: histItem, defaultCollapsed: false })),
      );
      assert.ok(expandedWorkingHtml.includes('data-action-mode="working_readonly"'));
      assert.ok(expandedWorkingHtml.includes("disabled"));
      assert.ok(!expandedWorkingHtml.includes('data-testid="proxy-custom-reply-btn"'));

      for (const terminalStatus of ["done", "canceled"] as const) {
        const termHtml = renderToStaticMarkup(
          React.createElement(ToastProvider, null, React.createElement(AssistantProjectProxyCard, {
            bot: botA,
            item: makeItem(botA.projectId, `item-${terminalStatus}`, FULL_SPEC, terminalStatus),
            defaultCollapsed: false,
          })),
        );
        assert.ok(!termHtml.includes('data-testid="proxy-accept-all-btn"'), `${terminalStatus} must not render 全采纳`);
        assert.ok(!termHtml.includes('data-testid="proxy-custom-reply-btn"'), `${terminalStatus} must not render 自定义回复`);
        assert.ok(termHtml.includes('data-testid="proxy-enter-project-btn"'));
      }

      // F) Flat Advisor card preserves exact 5 columns, read-only badge, data-label & 0 time estimates
      const advHtml = renderToStaticMarkup(
        React.createElement(AdvisorConsultCard, {
          table: makeAdvisorTable(),
          onAdoptOption: () => {},
          onCollapse: () => {},
        }),
      );
      assert.ok(advHtml.includes(ADVISOR_READ_ONLY_BADGE_LABEL));
      for (const col of ADVISOR_TABLE_COLUMNS) {
        assert.ok(advHtml.includes(ADVISOR_COLUMN_LABELS[col]));
        assert.ok(advHtml.includes(`data-label="${ADVISOR_COLUMN_LABELS[col]}"`));
      }
      assert.equal(containsTimeEstimate(advHtml), false);
      assert.ok(advHtml.includes("采纳此倾向"));
      assert.ok(advHtml.includes("收起对比"));
    } finally {
      projectBotStore.set({ ...projectBotStore.get(), overview: prevOverview, itemsByProject: prevItemsByProject });
      assistantStore.set(prevAsst);
    }
  });

  test("3. Real Chromium CDP interactive security & UX checks: single surface, draft guards, Escape focus return, cross-item fence, and narrow 420px / 1.6x layout", async (t) => {
    const chromePath = findHeadlessChromeBinary();
    if (!chromePath) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const botGateway = makeBot("proj-gateway", "网关推进");
    const botSearch = makeBot("proj-search", "检索优化", "#2563EB");
    const historicalWorkingItem = makeItem(botGateway.projectId, "item-hist-working", FULL_SPEC, "working", "历史已拍板网关限流事项");
    let currentPendingItem: ProjectItemRecord = makeItem(botGateway.projectId, "item-zero-1", {}, "needs_you", "待补齐 0/6 边界事项");
    let currentBot: ProjectBotRecord = botGateway;
    const replyPosts: Array<{ itemId: string; body: Record<string, unknown> }> = [];
    const handoverPosts: Array<{ projectId: string }> = [];
    let holdAdvisorConsult: (() => void) | null = null;
    let holdNextAdvisor = false;
    let holdReplySubmit: ((status: number) => void) | null = null;
    let holdNextReply = false;
    const wsSockets = new Set<net.Socket>();
    const now = Date.now();
    const viewerDev = { id: "viewer-test", name: "测试桌面", kind: "viewer", online: true, lastSeenAt: now };
    const hostDev = { id: "host-1", name: "测试主机", kind: "host", online: true, lastSeenAt: now };

    const relayServer = http.createServer((req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS");
      if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
      const p = new URL(req.url || "/", "http://127.0.0.1").pathname;
      const json = (st: number, data: unknown) => {
        res.writeHead(st, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(data));
      };
      const readBody = async (): Promise<Record<string, unknown>> => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      };

      if (p === "/v1/assistant/project-bots/overview") {
        return json(200, {
          generatedAt: Date.now(),
          llmCalls: 0,
          activeProjectId: currentBot.projectId,
          totalProjects: 1,
          totals: {
            needs_you: currentPendingItem.status === "needs_you" ? 1 : 0,
            blocked: 0,
            working: currentPendingItem.status === "working" ? 2 : 1,
            ready_to_ship: 0,
            done: 0,
            archived: 0,
          },
          projects: [{
            bot: currentBot,
            counts: {
              needs_you: currentPendingItem.status === "needs_you" ? 1 : 0,
              blocked: 0,
              working: currentPendingItem.status === "working" ? 2 : 1,
              ready_to_ship: 0,
              done: 0,
              archived: 0,
            },
            totalItems: 2,
            latestNeedsYouItem: currentPendingItem.status === "needs_you" ? currentPendingItem : undefined,
            latestUpdatedAt: currentPendingItem.updatedAt,
          }],
        });
      }
      if (p === "/v1/assistant/project-bots") return json(200, { bots: [currentBot] });
      if (p.endsWith("/advisor/consult") && req.method === "POST") {
        void (async () => {
          const body = await readBody();
          const itemId = String(body.itemId ?? "");
          const table = makeAdvisorTable(itemId === "item-full-a" ? "方案 A：来自旧项 A 的污染倾向" : "方案 A：最小增量闭环");
          const reply = () => json(200, { table, isolated: true, readOnly: true, item: { ...currentPendingItem, advisorTable: table } });
          if (holdNextAdvisor) {
            holdNextAdvisor = false;
            holdAdvisorConsult = reply;
            return;
          }
          reply();
        })();
        return;
      }
      if (/\/v1\/assistant\/project-bots\/[^/]+\/items\/[^/]+$/.test(p) && req.method === "GET") {
        const segs = p.split("/");
        const itemId = decodeURIComponent(segs[segs.length - 1] ?? "");
        if (itemId === historicalWorkingItem.itemId) return json(200, { item: historicalWorkingItem });
        return json(200, { item: currentPendingItem });
      }
      if (/\/v1\/assistant\/project-bots\/[^/]+\/items\/[^/]+\/reply$/.test(p) && req.method === "POST") {
        void (async () => {
          const body = await readBody();
          const segs = p.split("/");
          const itemId = decodeURIComponent(segs[segs.length - 2] ?? "");
          const finish = (status: number) => {
            if (status >= 400) {
              json(status, { error: "上游服务暂不可用，请重试" });
              return;
            }
            replyPosts.push({ itemId, body });
            currentPendingItem = { ...currentPendingItem, status: "working", updatedAt: Date.now() };
            json(200, { item: currentPendingItem });
          };
          if (holdNextReply) {
            holdNextReply = false;
            holdReplySubmit = finish;
            return;
          }
          finish(200);
        })();
        return;
      }
      if (/\/v1\/assistant\/project-bots\/[^/]+\/handover$/.test(p) && req.method === "POST") {
        handoverPosts.push({ projectId: currentBot.projectId });
        return json(200, { deduplicated: false, preservedMessageCount: 2 });
      }
      if (p === "/v1/assistant" || p === "/v1/assistant/thread" || p === "/v1/assistant/history" || p === "/v1/assistant/messages") {
        return json(200, {
          items: [
            { id: "u-1", ts: now - 60_000, role: "user", text: "看看待确认方案", via: "text" },
            {
              id: "a-hist-1",
              ts: now - 50_000,
              role: "assistant",
              text: "已同步历史事项进度。",
              via: "text",
              incidentKey: formatProjectProxyMarker(botGateway.projectId, historicalWorkingItem.itemId),
            },
          ],
          busy: false, ready: true, loaded: true, hasMore: false, model: "gpt-5.4", reminders: [],
          settings: { customName: "小羊", tutorialStatus: 2, plugins: {} },
        });
      }
      if (p === "/v1/assistant/status") return json(200, { configured: true, busy: false });
      if (p === "/v1/assistant/config") {
        return json(200, {
          rev: 2, name: "小羊", executionMode: "model", onboardingCompleted: true,
          providers: [{ id: "custom", label: "custom", protocol: "openai", baseUrl: "https://api.example.com/v1", hasKey: true }],
          models: [{ provider: "custom", model: "gpt-5.4", effort: "high" }],
          acp: { harness: "claude", model: "", effort: "high", deviceId: "host-1" },
          connectors: [], plugins: {},
        });
      }
      if (p === "/v1/assistant/settings") return json(200, { configured: true, customName: "小羊", tutorialStatus: 2, plugins: {}, webSearch: { providers: [] } });
      if (p === "/v1/assistant/acp/harnesses") return json(200, { harnesses: [] });
      if (p === "/v1/assistant/bot-rooms") return json(200, { rooms: [] });
      if (p === "/v1/assistant/needs-you") return json(200, { generatedAt: Date.now(), nowCount: 1, todayCount: 0, items: [] });
      if (p === "/v1/assistant/memories") return json(200, { items: [], total: 0 });
      if (p === "/v1/health") return json(200, { ok: true, version: "0.3.46-beta.19", stun: { enabled: false } });
      return json(200, { ok: true });
    });

    relayServer.on("upgrade", (req, socket) => {
      const key = req.headers["sec-websocket-key"];
      if (!key) { socket.destroy(); return; }
      const accept = crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.on("error", () => {});
      const reqProto = String(req.headers["sec-websocket-protocol"] ?? "");
      const protoHdr = reqProto.split(",").map((s) => s.trim()).includes("herdr-pocket-v1")
        ? "Sec-WebSocket-Protocol: herdr-pocket-v1\r\n"
        : "";
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${protoHdr}\r\n`);
      wsSockets.add(socket);
      socket.on("close", () => wsSockets.delete(socket));
      sendWsText(socket, { type: "welcome", version: PROTOCOL_VERSION, serverVersion: "0.3.46-beta.19", tutorialStatus: 2, uiState: {}, device: viewerDev, seq: 1 });
      sendWsText(socket, { type: "snapshot", seq: 1, devices: [hostDev, viewerDev], spaces: [], agents: [] });
    });

    await new Promise<void>((resolve) => relayServer.listen(0, "127.0.0.1", () => resolve()));
    const relayPort = (relayServer.address() as net.AddressInfo).port;
    const relayUrl = `http://127.0.0.1:${relayPort}`;

    const vitePort = await reserveLoopbackPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-proxy-polish-vite-"));
    let vite: ViteDevServer | null = null;
    let chromeProc: ChildProcess | null = null;
    let ws: WebSocket | null = null;
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-proxy-polish-chrome-"));

    try {
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir: viteCacheDir,
        logLevel: "silent",
        server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      });
      await vite.listen();
      const appUrl = `http://127.0.0.1:${vitePort}/`;

      const isHeadlessShell = path.basename(chromePath).includes("headless-shell");
      chromeProc = spawn(chromePath, [
        isHeadlessShell ? "--headless" : "--headless=new",
        ...(process.platform === "linux" ? ["--no-sandbox"] : []),
        "--no-first-run", "--use-mock-keychain", "--password-store=basic",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
        "--disable-gpu", "--disable-dev-shm-usage", "--no-default-browser-check", "--mute-audio",
        "--disable-background-networking", "--disable-extensions", "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`, "about:blank",
      ], { stdio: ["ignore", "ignore", "pipe"] });

      const cdpPort = await new Promise<number>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error(`Chrome boot timeout: ${buf}`)), CHROME_BOOT_TIMEOUT_MS);
        chromeProc!.stderr!.on("data", (d) => {
          buf += String(d);
          const m = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(buf);
          if (m) { clearTimeout(timer); resolve(Number(m[1])); }
        });
      });

      const targets = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
      const pageTarget = targets.find((x) => x.type === "page") ?? ((await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json()) as { webSocketDebuggerUrl: string });
      ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
      await new Promise<void>((resolve, reject) => {
        ws!.addEventListener("open", () => resolve(), { once: true });
        ws!.addEventListener("error", () => reject(new Error("CDP WS failed")), { once: true });
      });

      let nextId = 1;
      const inflight = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: Record<string, unknown> };
        if (typeof msg.id === "number" && inflight.has(msg.id)) {
          const slot = inflight.get(msg.id)!;
          inflight.delete(msg.id);
          if (msg.error) slot.reject(new Error(msg.error.message));
          else slot.resolve(msg.result);
          return;
        }
        if (msg.method === "Runtime.exceptionThrown") {
          const ex = msg.params?.exceptionDetails as { exception?: { description?: string } } | undefined;
          pageErrors.push(ex?.exception?.description || "uncaught exception");
        } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
          const args = (msg.params.args as Array<{ value?: unknown; description?: string }> | undefined) || [];
          consoleErrors.push(args.map((a) => String(a.value ?? a.description ?? "")).join(" "));
        }
      });

      const send = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const id = nextId++;
          const timer = setTimeout(() => {
            inflight.delete(id);
            reject(new Error(`CDP timeout: ${method}`));
          }, CDP_STEP_TIMEOUT_MS);
          inflight.set(id, {
            resolve: (v) => { clearTimeout(timer); resolve(v as Record<string, unknown>); },
            reject: (e) => { clearTimeout(timer); reject(e); },
          });
          ws!.send(JSON.stringify({ id, method, params }));
        });
      ws.addEventListener("close", () => {
        for (const [id, slot] of inflight.entries()) {
          inflight.delete(id);
          slot.reject(new Error("CDP WebSocket closed unexpectedly"));
        }
      });

      const evalJs = async <T,>(expr: string): Promise<T> => {
        const res = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
        const ex = res.exceptionDetails as { exception?: { description?: string }; text?: string } | undefined;
        if (ex) throw new Error(ex.exception?.description || ex.text || "eval failed");
        return (res.result as { value?: T } | undefined)?.value as T;
      };

      const waitUntil = async (expr: string, label: string) => {
        const t0 = Date.now();
        while (Date.now() - t0 < CDP_STEP_TIMEOUT_MS) {
          if (await evalJs<boolean>(expr)) return;
          await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
        }
        throw new Error(`Timed out waiting for: ${label}`);
      };

      let navSeq = 0;
      const loadApp = async (width = 1440, height = 900, scale = 1) => {
        await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false });
        const initScript = `
          if (location.protocol !== "about:") {
            localStorage.clear(); sessionStorage.clear();
            localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({ server: ${JSON.stringify(relayUrl)}, lastServer: ${JSON.stringify(relayUrl)}, deviceName: "测试桌面", deviceId: "viewer-test", token: "tok-test" }));
            localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({ theme: "light", onboarding: "done", tutorialStatus: 2, h5LayoutMode: "desktop", textScale: ${scale}, sidebarCollapsed: false }));
            localStorage.setItem("herdr.assistantOnboardingDismissedByServer.v1", JSON.stringify({ [${JSON.stringify(relayUrl)}]: { status: "completed", version: 99, updatedAt: Date.now() } }));
          }
        `;
        const added = await send("Page.addScriptToEvaluateOnNewDocument", { source: initScript });
        try {
          navSeq += 1;
          const url = `${appUrl}?r=${navSeq}`;
          await send("Page.navigate", { url });
          await waitUntil(`location.href === ${JSON.stringify(url)} && document.readyState === "complete"`, "page load");
        } finally {
          if (typeof added.identifier === "string") {
            await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: added.identifier }).catch(() => {});
          }
        }
        await waitUntil(`(() => {
          const later = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "稍后再说");
          if (later instanceof HTMLElement) later.click();
          if (document.querySelector('[data-testid="project-overview-strip"] [data-testid="assistant-project-proxy-card"]')) return true;
          const asstBtn = document.querySelector(".v3-primary-row.is-assistant");
          if (asstBtn instanceof HTMLElement && asstBtn.getClientRects().length > 0) asstBtn.click();
          return false;
        })()`, "proxy card mounted");
      };

      const setReactInputValue = async (selector: string, val: string) => {
        await evalJs(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) throw new Error("missing " + ${JSON.stringify(selector)});
          const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, "value");
          desc.set.call(el, ${JSON.stringify(val)});
          el.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
      };

      await send("Page.enable");
      await send("Runtime.enable");

      // Phase A: 0/6 server item — typing all 6 draft fields + hiding MUST NOT promote to `全采纳`
      await loadApp(1440, 900, 1);
      await evalJs(`document.querySelector('[data-testid="proxy-accept-all-btn"]')?.click()`);
      await waitUntil(`Boolean(document.querySelector('[data-testid="proxy-custom-reply-form"]'))`, "0/6 reply form opened");
      for (const [k, v] of Object.entries(FULL_SPEC)) {
        await setReactInputValue(`[data-testid="proxy-field-input-${k}"]`, v);
      }
      await evalJs(`document.querySelector('[data-testid="proxy-form-hide-btn"]')?.click()`);
      await waitUntil(`!document.querySelector('[data-testid="proxy-custom-reply-form"]')`, "0/6 reply form hidden");

      const zeroAfterDraft = await evalJs<{ completeAttr: string | null; actionMode: string | null; dirtyText: string }>(`(() => {
        const strip = document.querySelector('[data-testid="project-overview-strip"]');
        const card = strip?.querySelector('[data-testid="assistant-project-proxy-card"]');
        const btn = strip?.querySelector('[data-testid="proxy-accept-all-btn"]');
        const banner = strip?.querySelector('[data-testid="proxy-dirty-draft-banner"]');
        return {
          completeAttr: card?.getAttribute("data-alignment-complete") ?? null,
          actionMode: btn?.getAttribute("data-action-mode") ?? null,
          dirtyText: (banner?.textContent ?? "").trim(),
        };
      })()`);
      assert.equal(zeroAfterDraft.completeAttr, "false", "0/6 draft edit must not promote card to complete");
      assert.equal(zeroAfterDraft.actionMode, "fill_alignment", "0/6 primary CTA must remain 补充要点");
      assert.ok(zeroAfterDraft.dirtyText.includes("有未提交的草稿"), "dirty banner shows concise copy");
      assert.ok(!zeroAfterDraft.dirtyText.includes("已确认方案"), "dirty banner must not mislead on unconfirmed items");
      assert.equal(replyPosts.length, 0);

      // Phase B: Switch to 6/6 item — test single active surface, Advisor non-overwrite adoption,
      // dirty-draft guard on 全采纳, Escape focus return on 更多, and clean server-only submission.
      currentPendingItem = makeItem(botGateway.projectId, "item-full-1", FULL_SPEC, "needs_you");
      await loadApp(1440, 900, 1);

      // Open details -> switch to Advisor -> details must auto-collapse & Advisor reading keeps only outOfScope (goal/constraints hidden, restored on collapse)
      await evalJs(`document.querySelector('[data-testid="proxy-details-toggle-btn"]')?.click()`);
      await waitUntil(`Boolean(document.querySelector('[data-testid="proxy-alignment-extra-list"]'))`, "extra details opened");
      await evalJs(`document.querySelector('[data-testid="proxy-consult-advisor-btn"]')?.click()`);
      await waitUntil(`Boolean(document.querySelector('[data-testid="advisor-five-col-table"]'))`, "advisor opened");
      const advFocus = await evalJs<{ hasExtra: boolean; factsText: string }>(`(() => ({
        hasExtra: Boolean(document.querySelector('[data-testid="proxy-alignment-extra-list"]')),
        factsText: document.querySelector('[data-testid="proxy-key-facts"]')?.textContent ?? "",
      }))()`);
      assert.equal(advFocus.hasExtra, false, "opening Advisor must collapse details panel");
      assert.ok(advFocus.factsText.includes("不做范围"), "Advisor focus keeps explicit outOfScope visible");
      assert.ok(!advFocus.factsText.includes(FULL_SPEC.goal), "Advisor focus defers goal/constraints so Advisor isn't stacked below full form");

      // Collapse Advisor -> restores goal/constraints cleanly
      await evalJs(`document.querySelector('[data-testid="advisor-card-collapse-btn"]')?.click()`);
      await waitUntil(`!document.querySelector('[data-testid="advisor-five-col-table"]')`, "advisor collapsed");
      const restoredFacts = await evalJs<string>(`document.querySelector('[data-testid="proxy-key-facts"]')?.textContent ?? ""`);
      assert.ok(restoredFacts.includes(FULL_SPEC.goal) && restoredFacts.includes(FULL_SPEC.constraints), "collapsing Advisor restores original key facts");

      // Open custom reply, type user draft text + dirty constraint, switch to Advisor, adopt preferred option:
      // MUST preserve user draft text AND MUST NOT auto-approve!
      await evalJs(`document.querySelector('[data-testid="proxy-custom-reply-btn"]')?.click()`);
      await waitUntil(`Boolean(document.querySelector('[data-testid="proxy-custom-reply-form"]'))`, "reply opened");
      await setReactInputValue('[data-testid="proxy-reply-textarea"]', "保留现有灰度监控");
      await setReactInputValue('[data-testid="proxy-field-input-constraints"]', "未提交的临时草稿约束");
      await evalJs(`document.querySelector('[data-testid="proxy-consult-advisor-btn"]')?.click()`);
      await waitUntil(`Boolean(document.querySelector('[data-testid="advisor-adopt-preferred-btn"]'))`, "advisor re-opened");
      await evalJs(`document.querySelector('[data-testid="advisor-adopt-preferred-btn"]')?.click()`);
      await waitUntil(`Boolean(document.querySelector('[data-testid="proxy-custom-reply-form"]'))`, "adopt opened reply draft");
      const adoptedTextarea = await evalJs<string>(`document.querySelector('[data-testid="proxy-reply-textarea"]')?.value ?? ""`);
      assert.ok(adoptedTextarea.includes("保留现有灰度监控"), "Advisor adoption must preserve existing user draft");
      assert.ok(adoptedTextarea.includes("方案 A：最小增量闭环"), "Advisor adoption must append preferred option");
      assert.equal(replyPosts.length, 0, "Advisor adoption must never auto-approve");

      // Hide reply while dirty, then click 全采纳 -> MUST BLOCK & upgrade in-place (zero duplicate buttons!)
      await evalJs(`document.querySelector('[data-testid="proxy-form-hide-btn"]')?.click()`);
      await waitUntil(`!document.querySelector('[data-testid="proxy-custom-reply-form"]')`, "reply hidden");
      await evalJs(`document.querySelector('[data-testid="proxy-accept-all-btn"]')?.click()`);
      await waitUntil(`Boolean(document.querySelector('[data-testid="proxy-guard-discard-btn"]'))`, "dirty guard shown");
      assert.equal(replyPosts.length, 0, "dirty draft must block silent 全采纳");
      const guardBtnCounts = await evalJs<{ resumeCount: number; discardCount: number }>(`({
        resumeCount: document.querySelectorAll('[data-testid="proxy-resume-draft-btn"], [data-testid="proxy-guard-resume-btn"]').length,
        discardCount: document.querySelectorAll('[data-testid="proxy-discard-draft-btn"], [data-testid="proxy-guard-discard-btn"]').length,
      })`);
      assert.equal(guardBtnCounts.resumeCount, 1, "must upgrade dirty bar in-place without duplicate 继续编辑 buttons");
      assert.equal(guardBtnCounts.discardCount, 1, "must upgrade dirty bar in-place without duplicate 放弃草稿 buttons");

      // Verify historical pbproxy card inside .bubble-row.assistant never collapses to 30px vertical strip!
      await waitUntil(`Boolean(document.querySelector('.bubble-row.assistant [data-item-id="item-hist-working"]'))`, "historical card mounted");
      const hist1440 = await evalJs<{ cardW: number; cardH: number; proseW: number }>(`(() => {
        const card = document.querySelector('.bubble-row.assistant [data-item-id="item-hist-working"]');
        const prose = card.querySelector('.asst-proxy-prose');
        const cr = card.getBoundingClientRect();
        const pr = prose ? prose.getBoundingClientRect() : { width: 0 };
        return { cardW: Math.round(cr.width), cardH: Math.round(cr.height), proseW: Math.round(pr.width) };
      })()`);
      assert.ok(hist1440.cardW >= 600, `historical card must fill assistant column at 1440px, got ${hist1440.cardW}px`);
      assert.ok(hist1440.proseW >= 500, `historical prose must have full readable width, got ${hist1440.proseW}px`);
      assert.ok(hist1440.cardH < 150, `collapsed historical card must not stretch into vertical 1-char column, got ${hist1440.cardH}px`);

      // Expand historical working card -> 已采纳执行中 MUST be disabled and clicking it sends 0 POSTs!
      await evalJs(`document.querySelector('.bubble-row.assistant [data-item-id="item-hist-working"] [data-testid="proxy-card-collapse-btn"]')?.click()`);
      await waitUntil(`Boolean(document.querySelector('.bubble-row.assistant [data-item-id="item-hist-working"] [data-testid="proxy-accept-all-btn"]'))`, "historical working expanded");
      const histBtnState = await evalJs<{ disabled: boolean; mode: string | null }>(`(() => {
        const b = document.querySelector('.bubble-row.assistant [data-item-id="item-hist-working"] [data-testid="proxy-accept-all-btn"]');
        return { disabled: Boolean(b?.disabled), mode: b?.getAttribute("data-action-mode") ?? null };
      })()`);
      assert.equal(histBtnState.disabled, true, "historical working 已采纳执行中 must be disabled");
      assert.equal(histBtnState.mode, "working_readonly");
      await evalJs(`document.querySelector('.bubble-row.assistant [data-item-id="item-hist-working"] [data-testid="proxy-accept-all-btn"]')?.click()`);
      assert.equal(replyPosts.length, 0, "clicking disabled historical working button must send 0 POSTs");
      await evalJs(`document.querySelector('.bubble-row.assistant [data-item-id="item-hist-working"] [data-testid="proxy-card-collapse-btn"]')?.click()`);
      await waitUntil(`!document.querySelector('.bubble-row.assistant [data-item-id="item-hist-working"] [data-testid="proxy-accept-all-btn"]')`, "historical working re-collapsed");

      // Open 更多 -> 0 writes -> press Escape -> closes & returns focus to proxy-more-actions-btn
      await evalJs(`document.querySelector('[data-testid="proxy-more-actions-btn"]')?.click()`);
      await waitUntil(`Boolean(document.querySelector('[data-testid="proxy-more-actions-tray"]'))`, "more tray opened");
      assert.equal(handoverPosts.length, 0, "opening 更多 must trigger 0 writes");
      await evalJs(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await waitUntil(`!document.querySelector('[data-testid="proxy-more-actions-tray"]')`, "more tray closed on Escape");
      assert.equal(
        await evalJs<string | null>(`document.activeElement?.getAttribute("data-testid") ?? null`),
        "proxy-more-actions-btn",
        "Escape must return focus to 更多 trigger",
      );

      // Phase B2 (Deferred write-lock regression, zero timers):
      // Resume draft, enter DRAFT_A -> hold POST /reply -> verify readOnly + disabled switches + keystroke blocked ->
      // release 503 -> verify unlocked & DRAFT_A preserved -> append +DRAFT_B -> hold POST /reply -> release 200 -> exact A+B sent!
      await evalJs(`document.querySelector('[data-testid="proxy-guard-resume-btn"]')?.click()`);
      await waitUntil(`Boolean(document.querySelector('[data-testid="proxy-custom-reply-form"]'))`, "resumed draft");
      await setReactInputValue('[data-testid="proxy-field-input-constraints"]', FULL_SPEC.constraints);
      await setReactInputValue('[data-testid="proxy-reply-textarea"]', "DRAFT_A");
      holdNextReply = true;
      await evalJs(`document.querySelector('[data-testid="proxy-custom-submit-btn"]')?.click()`);
      await waitUntil(`document.querySelector('[data-testid="proxy-custom-reply-form"]')?.getAttribute("data-write-locked") === "true"`, "reply write locked");

      const lockAudit = await evalJs<{
        taReadOnly: boolean; taDisabled: boolean; fieldReadOnly: boolean;
        discardDisabled: boolean; hideDisabled: boolean; submitDisabled: boolean;
        detailsDisabled: boolean; advisorDisabled: boolean;
      }>(`(() => {
        const ta = document.querySelector('[data-testid="proxy-reply-textarea"]');
        const fld = document.querySelector('[data-testid="proxy-field-input-goal"]');
        return {
          taReadOnly: Boolean(ta?.readOnly),
          taDisabled: Boolean(ta?.disabled),
          fieldReadOnly: Boolean(fld?.readOnly),
          discardDisabled: Boolean(document.querySelector('[data-testid="proxy-form-discard-btn"]')?.disabled),
          hideDisabled: Boolean(document.querySelector('[data-testid="proxy-form-hide-btn"]')?.disabled),
          submitDisabled: Boolean(document.querySelector('[data-testid="proxy-custom-submit-btn"]')?.disabled),
          detailsDisabled: Boolean(document.querySelector('[data-testid="proxy-details-toggle-btn"]')?.disabled),
          advisorDisabled: Boolean(document.querySelector('[data-testid="proxy-consult-advisor-btn"]')?.disabled),
        };
      })()`);
      assert.equal(lockAudit.taReadOnly, true, "textarea must be readOnly during in-flight write");
      assert.equal(lockAudit.taDisabled, false, "textarea must stay selectable/scrollable (readOnly, not disabled)");
      assert.equal(lockAudit.fieldReadOnly, true, "alignment inputs must be readOnly during in-flight write");
      assert.equal(lockAudit.discardDisabled, true);
      assert.equal(lockAudit.hideDisabled, true);
      assert.equal(lockAudit.submitDisabled, true);
      assert.equal(lockAudit.detailsDisabled, true);
      assert.equal(lockAudit.advisorDisabled, true);

      // Attempt real CDP text insertion while write-locked -> MUST NOT mutate DRAFT_A!
      await evalJs(`document.querySelector('[data-testid="proxy-reply-textarea"]')?.focus()`);
      await send("Input.insertText", { text: "+DRAFT_B" });
      assert.equal(
        await evalJs<string>(`document.querySelector('[data-testid="proxy-reply-textarea"]')?.value ?? ""`),
        "DRAFT_A",
        "typing while POST /reply is in flight must not lose +DRAFT_B",
      );

      // Release deferred reply as 503 -> unlocks & preserves DRAFT_A so user can append +DRAFT_B
      assert.ok(holdReplySubmit, "expected deferred POST /reply");
      holdReplySubmit!(503);
      holdReplySubmit = null;
      await waitUntil(`document.querySelector('[data-testid="proxy-custom-reply-form"]')?.getAttribute("data-write-locked") === "false"`, "unlocked after 503");
      assert.equal(
        await evalJs<string>(`document.querySelector('[data-testid="proxy-reply-textarea"]')?.value ?? ""`),
        "DRAFT_A",
        "503 failure must preserve original draft",
      );
      await evalJs(`(() => { const ta = document.querySelector('[data-testid="proxy-reply-textarea"]'); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); })()`);
      await send("Input.insertText", { text: "+DRAFT_B" });
      assert.equal(
        await evalJs<string>(`document.querySelector('[data-testid="proxy-reply-textarea"]')?.value ?? ""`),
        "DRAFT_A+DRAFT_B",
      );

      // Submit again and settle with 200 -> exact DRAFT_A+DRAFT_B sent, card settles cleanly
      holdNextReply = true;
      await evalJs(`document.querySelector('[data-testid="proxy-custom-submit-btn"]')?.click()`);
      await waitUntil(`document.querySelector('[data-testid="proxy-custom-reply-form"]')?.getAttribute("data-write-locked") === "true"`, "second reply write locked");
      holdReplySubmit!(200);
      holdReplySubmit = null;
      await waitUntil(`Boolean(document.querySelector('[data-testid="project-overview-strip"][data-receipt-state="settled"]'))`, "settled 1-line receipt");
      assert.equal(replyPosts.length, 1);
      assert.equal(replyPosts[0]!.body.text, "DRAFT_A+DRAFT_B");

      // Phase B3 (Deferred read-only Advisor: reply -> click Advisor -> keep typing space+word -> Advisor resolves without stealing focus or swallowing space!):
      currentPendingItem = makeItem(botGateway.projectId, "item-adv-readonly", { ...FULL_SPEC, goal: "Run tests" }, "needs_you", "顾问只读不误锁验证");
      await loadApp(1440, 900, 1);
      await evalJs(`document.querySelector('[data-testid="project-overview-strip"] [data-testid="proxy-custom-reply-btn"]')?.click()`);
      await waitUntil(`Boolean(document.querySelector('[data-testid="proxy-custom-reply-form"]'))`, "reply opened before advisor");
      // Verify trailing space is preserved when typing " " then "now" after "Run tests"
      await evalJs(`(() => { const inp = document.querySelector('[data-testid="proxy-field-input-goal"]'); inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); })()`);
      await send("Input.insertText", { text: " " });
      await send("Input.insertText", { text: "now" });
      assert.equal(
        await evalJs<string>(`document.querySelector('[data-testid="proxy-field-input-goal"]')?.value ?? ""`),
        "Run tests now",
        "trailing space in controlled alignment field must never be swallowed",
      );
      // Now click Advisor while reply is open, then keep typing in textarea before Advisor resolves
      holdNextAdvisor = true;
      await evalJs(`document.querySelector('[data-testid="project-overview-strip"] [data-testid="proxy-consult-advisor-btn"]')?.click()`);
      await waitUntil(`document.querySelector('[data-testid="project-overview-strip"] [data-testid="proxy-consult-advisor-btn"]')?.textContent?.includes("顾问对比中")`, "advisor in flight");
      assert.equal(
        await evalJs<boolean>(`Boolean(document.querySelector('[data-testid="proxy-reply-textarea"]')?.readOnly)`),
        false,
        "read-only Advisor consultation must never lock reply editor",
      );
      await evalJs(`document.querySelector('[data-testid="proxy-reply-textarea"]')?.focus()`);
      await send("Input.insertText", { text: "顾问加载中继续打字" });
      // Release Advisor -> MUST ONLY cache result: reply stays open, focus stays on textarea, zero overwrite or POST!
      assert.ok(holdAdvisorConsult, "expected held read-only advisor");
      holdAdvisorConsult!();
      holdAdvisorConsult = null;
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))`);
      const afterAdvWhileTyping = await evalJs<{ formOpen: boolean; activeTestId: string | null; taVal: string }>(`({
        formOpen: Boolean(document.querySelector('[data-testid="proxy-custom-reply-form"]')),
        activeTestId: document.activeElement?.getAttribute("data-testid") ?? null,
        taVal: document.querySelector('[data-testid="proxy-reply-textarea"]')?.value ?? "",
      })`);
      assert.equal(afterAdvWhileTyping.formOpen, true, "Advisor response after user edited must NOT collapse reply form");
      assert.equal(afterAdvWhileTyping.activeTestId, "proxy-reply-textarea", "Advisor response must NOT steal focus from active input");
      assert.equal(afterAdvWhileTyping.taVal, "顾问加载中继续打字");
      assert.equal(replyPosts.length, 1, "read-only Advisor must never send reply POST");

      // Discard dirty draft -> click 全采纳 -> submits clean server snapshot only (mode: accept_all)
      await evalJs(`document.querySelector('[data-testid="proxy-form-discard-btn"]')?.click()`);
      await waitUntil(`!document.querySelector('[data-testid="proxy-custom-reply-form"]')`, "reply discarded cleanly");
      await evalJs(`document.querySelector('[data-testid="project-overview-strip"] [data-testid="proxy-accept-all-btn"]')?.click()`);
      await waitUntil(`Boolean(document.querySelector('[data-testid="project-overview-strip"][data-receipt-state="settled"]'))`, "clean server accept_all settled");
      assert.equal(replyPosts.length, 2);
      assert.equal(replyPosts[1]!.body.mode, "accept_all");
      assert.equal((replyPosts[1]!.body.alignment as Record<string, string>).constraints, FULL_SPEC.constraints);

      // Phase C: 420×640 @ 1.6x — verify historical width, 更多 scroll-anchor preservation (tray visible & hit-testable!), and cross-item fence
      currentBot = botGateway;
      currentPendingItem = makeItem(botGateway.projectId, "item-full-a", FULL_SPEC, "needs_you", "项目 A 事项");
      await loadApp(420, 640, 1.6);
      await waitUntil(`Boolean(document.querySelector('.bubble-row.assistant [data-item-id="item-hist-working"]'))`, "420 1.6x historical card mounted");
      const hist420 = await evalJs<{ cardW: number; proseW: number }>(`(() => {
        const card = document.querySelector('.bubble-row.assistant [data-item-id="item-hist-working"]');
        const prose = card.querySelector('.asst-proxy-prose');
        return { cardW: Math.round(card.getBoundingClientRect().width), proseW: Math.round(prose ? prose.getBoundingClientRect().width : 0) };
      })()`);
      assert.ok(hist420.cardW >= 260, `420px 1.6x historical card must fill full column width, got ${hist420.cardW}px`);
      assert.ok(hist420.proseW >= 220, `420px 1.6x historical prose must be readable width, got ${hist420.proseW}px`);

      // Scroll down to 更多 at 420x640 @ 1.6x, open 更多 -> tray items MUST stay inside viewport & clickable,
      // progress chevron stays on the same line as progress count, and 更多 button stays on the same row as 全采纳!
      await evalJs(`(() => {
        const b = document.querySelector('[data-testid="project-overview-strip"] [data-testid="proxy-more-actions-btn"]');
        b.scrollIntoView({ block: "center" });
        b.click();
      })()`);
      await waitUntil(`Boolean(document.querySelector('[data-testid="project-overview-strip"] [data-testid="proxy-more-actions-tray"]'))`, "420 1.6x more tray opened");
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => r(1)))))`);
      const more420 = await evalJs<{
        clipped: string[]; missed: string[];
        chevronRowDeltaY: number; moreRowDeltaY: number;
      }>(`(() => {
        const strip = document.querySelector('[data-testid="project-overview-strip"]');
        const scR = document.querySelector('.asst-chat-scroll').getBoundingClientRect();
        const countR = strip.querySelector('.asst-proxy-progress-count').getBoundingClientRect();
        const chevR = strip.querySelector('[data-testid="proxy-details-toggle-btn"] svg').getBoundingClientRect();
        const acceptR = strip.querySelector('[data-testid="proxy-accept-all-btn"]').getBoundingClientRect();
        const moreBtn = strip.querySelector('[data-testid="proxy-more-actions-btn"]');
        const moreBtnR = moreBtn.getBoundingClientRect();
        const btns = [
          moreBtn,
          ...strip.querySelectorAll('[data-testid="proxy-more-actions-tray"] button'),
        ].filter(Boolean);
        const clipped = [], missed = [];
        for (const b of btns) {
          const r = b.getBoundingClientRect();
          const nm = b.dataset.testid || b.textContent.trim();
          if (r.top < scR.top - 1 || r.bottom > scR.bottom + 1 || r.left < -0.5 || r.right > innerWidth + 0.5) clipped.push(nm);
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          if (!hit || !b.contains(hit)) missed.push(nm);
        }
        return {
          clipped,
          missed,
          chevronRowDeltaY: Math.abs((chevR.top + chevR.height / 2) - (countR.top + countR.height / 2)),
          moreRowDeltaY: Math.abs((moreBtnR.top + moreBtnR.height / 2) - (acceptR.top + acceptR.height / 2)),
        };
      })()`);
      assert.deepEqual(more420.clipped, [], `420x640 1.6x 更多 & tray clipped: ${more420.clipped.join(", ")}`);
      assert.deepEqual(more420.missed, [], `420x640 1.6x 更多 & tray missed hit-test: ${more420.missed.join(", ")}`);
      assert.ok(more420.chevronRowDeltaY <= 5, `progress chevron dropped onto separate row (deltaY=${more420.chevronRowDeltaY})`);
      assert.ok(more420.moreRowDeltaY <= 6, `更多 button wrapped off primary action row when tray opened (deltaY=${more420.moreRowDeltaY})`);
      await evalJs(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await waitUntil(`!document.querySelector('[data-testid="project-overview-strip"] [data-testid="proxy-more-actions-tray"]')`, "420 1.6x more closed on Escape");
      assert.equal(
        await evalJs<string | null>(`document.activeElement?.getAttribute("data-testid") ?? null`),
        "proxy-more-actions-btn",
        "Escape at 420x640 1.6x must return focus to 更多 button",
      );
      holdNextAdvisor = true;
      await evalJs(`document.querySelector('[data-testid="proxy-consult-advisor-btn"]')?.click()`);
      await waitUntil(`document.querySelector('[data-testid="proxy-consult-advisor-btn"]')?.textContent?.includes("对比中")`, "item A advisor in-flight");

      // Switch server overview to project B item B and trigger reload before A resolves
      currentBot = botSearch;
      currentPendingItem = makeItem(botSearch.projectId, "item-full-b", FULL_SPEC, "needs_you", "项目 B 事项");
      await evalJs(`window.dispatchEvent(new Event("focus"))`);
      // Refresh overview explicitly via navigating/re-fetching is unnecessary if we trigger store load via WS reconnect:
      for (const s of [...wsSockets]) s.destroy();
      await waitUntil(`document.querySelector('[data-testid="project-overview-strip"] [data-testid="assistant-project-proxy-card"]')?.getAttribute("data-item-id") === "item-full-b"`, "switched to item B");

      // Now release stale Advisor response from item A -> MUST NOT render on item B!
      assert.ok(holdAdvisorConsult, "expected held Advisor response for item A");
      holdAdvisorConsult!();
      holdAdvisorConsult = null;
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))`);
      assert.equal(
        await evalJs<boolean>(`Boolean(document.querySelector('[data-testid="project-overview-strip"] [data-testid="advisor-consult-card"]'))`),
        false,
        "stale Advisor response from switched item A must never land on item B",
      );

      // Verify narrow 420px Advisor expands with zero horizontal overflow
      await evalJs(`document.querySelector('[data-testid="project-overview-strip"] [data-testid="proxy-consult-advisor-btn"]')?.click()`);
      await waitUntil(`Boolean(document.querySelector('[data-testid="project-overview-strip"] [data-testid="advisor-five-col-table"]'))`, "420px advisor expanded");
      const narrowMetrics = await evalJs<{ cardOverflow: boolean; tableOverflow: boolean; thCount: number }>(`(() => {
        const strip = document.querySelector('[data-testid="project-overview-strip"]');
        const card = strip.querySelector('[data-testid="assistant-project-proxy-card"]');
        const table = strip.querySelector('[data-testid="advisor-five-col-table"]');
        return {
          cardOverflow: card.scrollWidth > card.clientWidth + 1,
          tableOverflow: table.scrollWidth > card.clientWidth + 1,
          thCount: table.querySelectorAll("thead th").length,
        };
      })()`);
      assert.equal(narrowMetrics.thCount, 5);
      assert.equal(narrowMetrics.cardOverflow, false);
      assert.equal(narrowMetrics.tableOverflow, false);

      // Phase D: Per-character DOM Range line-wrap audit for Advisor CJK copy across 1440@1, 1440@1.25, and 960@1.6
      for (const vp of [
        { label: "1440@1", width: 1440, height: 900, scale: 1 },
        { label: "1440@1.25", width: 1440, height: 900, scale: 1.25 },
        { label: "960@1.6", width: 960, height: 720, scale: 1.6 },
      ]) {
        await loadApp(vp.width, vp.height, vp.scale);
        await evalJs(`document.querySelector('[data-testid="project-overview-strip"] [data-testid="proxy-consult-advisor-btn"]')?.click()`);
        await waitUntil(`Boolean(document.querySelector('[data-testid="project-overview-strip"] [data-testid="advisor-five-col-table"]'))`, `advisor expanded at ${vp.label}`);
        await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))`);
        const rangeAudit = await evalJs<{ orphans: Array<{ sel: string; lastLine: string }>; overflowX: boolean; charCount: number }>(`(() => {
          const card = document.querySelector('[data-testid="project-overview-strip"] [data-testid="assistant-project-proxy-card"]');
          const targets = [
            card.querySelector('.asst-adv-lead-headline'),
            card.querySelector('.asst-adv-lead-reason'),
            ...card.querySelectorAll('.asst-adv-table tbody td'),
          ].filter(Boolean);
          const orphans = [];
          let charCount = 0;
          for (const el of targets) {
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            const lines = [];
            let node;
            while ((node = walker.nextNode())) {
              const txt = node.nodeValue || "";
              for (let i = 0; i < txt.length; i++) {
                const ch = txt[i];
                if (/\\s/.test(ch)) continue;
                charCount++;
                const rng = document.createRange();
                rng.setStart(node, i);
                rng.setEnd(node, i + 1);
                const r = rng.getBoundingClientRect();
                if (r.width === 0 && r.height === 0) continue;
                let bucket = lines.find((ln) => Math.abs(ln.y - r.top) <= 4);
                if (!bucket) { bucket = { y: r.top, chars: "" }; lines.push(bucket); }
                bucket.chars += ch;
              }
            }
            lines.sort((a, b) => a.y - b.y);
            if (lines.length >= 2) {
              const last = lines[lines.length - 1].chars;
              const effectiveCjk = last.replace(/[\\p{P}\\p{S}\\s]/gu, "");
              if (effectiveCjk.length === 1 && /[\\u4e00-\\u9fff]/.test(effectiveCjk)) {
                orphans.push({ sel: el.className || el.tagName, lastLine: last });
              }
            }
          }
          const table = card.querySelector('[data-testid="advisor-five-col-table"]');
          return {
            orphans,
            overflowX: card.scrollWidth > card.clientWidth + 1 || (table ? table.scrollWidth > card.clientWidth + 1 : false),
            charCount,
          };
        })()`);
        assert.deepEqual(rangeAudit.orphans, [], `${vp.label}: single-CJK orphan trailing lines detected: ${JSON.stringify(rangeAudit.orphans)}`);
        assert.equal(rangeAudit.overflowX, false, `${vp.label}: horizontal overflow detected`);
        assert.ok(rangeAudit.charCount >= 120, `${vp.label}: expected full Advisor text rendered, got ${rangeAudit.charCount} chars`);
      }

      assert.deepEqual(pageErrors, [], `pageErrors: ${JSON.stringify(pageErrors)}`);
      assert.deepEqual(consoleErrors, [], `consoleErrors: ${JSON.stringify(consoleErrors)}`);
    } finally {
      try { ws?.close(); } catch {}
      try { chromeProc?.kill("SIGTERM"); } catch {}
      await new Promise((r) => setTimeout(r, CHROME_CLOSE_GRACE_MS));
      try { chromeProc?.kill("SIGKILL"); } catch {}
      try { await vite?.close(); } catch {}
      for (const s of [...wsSockets]) { try { s.destroy(); } catch {} }
      relayServer.closeAllConnections?.();
      await new Promise<void>((resolve) => relayServer.close(() => resolve()));
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
    }
  });
});
