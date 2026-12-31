/**
 * Anti-forgery guardrail tests for:
 *   1. `scripts/verify/report-gate.mjs`:
 *      - Rejects duplicate SHA-256 or identical rendered pixels across Table 1/2/3 rows
 *      - Rejects missing `#e11d48` red-box pixels on raster table-row screenshots
 *      - Rejects undersized stubs and solid-color / empty canvases
 *      - Rejects disconnected / empty-shell placeholders in row attributes or capture manifest
 *      - Rejects < 2 distinct independent passing auditors (or author self-certification)
 *      - Passes genuine unique per-row red-box connected reports with >= 2 passing auditors
 *   2. `scripts/verify/product-scorecard.mjs` & `scripts/verify/scorecard/*`:
 *      - Rejects 95%-weight denominator inflation: skipped dimensions score strictly 0 and cap Grade at C
 *      - Executes real repeatable local deterministic D7 benchmarks (7/7 honest coverage)
 *      - Emits precise root-cause & headroom inventory for every low-scoring or skipped dimension
 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import {
  assertReportEvidence,
  checkReportSource,
  decodeDataImagePayload,
  inspectReport,
} from "../../scripts/verify/report-gate.mjs";
import { assembleScorecard, evaluateD7AiBenchmark } from "../../scripts/verify/scorecard/evaluators.mjs";
import { renderHtmlCardFragment, renderMarkdownReport } from "../../scripts/verify/scorecard/reporters.mjs";
import {
  DIMENSION_SPECS,
  INCOMPLETE_MAX_GRADE,
  buildLowDimensionRootCauses,
  computeHonestComposite,
} from "../../scripts/verify/scorecard/rubric.mjs";
import { auditAiBenchmark } from "../../scripts/verify/scorecard/staticAudits.mjs";
import { withQaBrowser } from "../../scripts/verify/ui-qa-clickthrough.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

/**
 * Generates synthetic real-PNG data URIs inside Headless Chromium with rich UI-like
 * colors so tests validate actual decoded pixel scanning (dimensions, distinct colors,
 * `#e11d48` red-box stroke, and SHA-256 uniqueness).
 */
async function makeCanvasShot(send, opts: {
  width?: number;
  height?: number;
  bg: string;
  seed: number;
  redBox?: boolean;
  solidOnly?: boolean;
}) {
  const { width = 420, height = 260, bg, seed, redBox = true, solidOnly = false } = opts;
  const { result, exceptionDetails } = await send("Runtime.evaluate", {
    returnByValue: true,
    expression: `(() => {
      const c = document.createElement("canvas");
      c.width = ${width};
      c.height = ${height};
      const ctx = c.getContext("2d");
      ctx.fillStyle = ${JSON.stringify(bg)};
      ctx.fillRect(0, 0, c.width, c.height);
      if (!${solidOnly}) {
        const palette = ["#1e293b", "#334155", "#64748b", "#f1f5f9", "#e2e8f0", "#0ea5e9", "#10b981", "#f59e0b", "#6366f1", "#ec4899"];
        for (let i = 0; i < 12; i++) {
          ctx.fillStyle = palette[(i + ${seed}) % palette.length];
          ctx.fillRect(14 + ((i * 29 + ${seed} * 17) % Math.max(20, c.width - 60)), 14 + ((i * 19 + ${seed} * 11) % Math.max(20, c.height - 40)), 44, 22);
        }
        ctx.fillStyle = ${bg === "#0f172a" ? '"#f8fafc"' : '"#0f172a"'};
        ctx.font = "bold 15px sans-serif";
        ctx.fillText("Atmamis Shot #" + ${seed}, 20, 36);
      }
      if (${redBox}) {
        ctx.strokeStyle = "#e11d48";
        ctx.lineWidth = 4;
        ctx.strokeRect(24 + (${seed} % 10), 48 + (${seed} % 8), Math.max(40, c.width - 72), Math.max(36, c.height - 84));
      }
      return c.toDataURL("image/png");
    })()`,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.text);
  return String(result.value);
}

function buildReportHtml(params: {
  rowShots: { f1: string; f2: string; c1: string; b1: string };
  lightShot: string;
  darkShot: string;
  captureManifest?: Record<string, unknown> | null;
  auditManifest?: Record<string, unknown> | null;
  f2ConnectionState?: string;
}) {
  const { rowShots, lightShot, darkShot, captureManifest, auditManifest, f2ConnectionState = "connected" } = params;
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Atmamis v0.3.46-beta.32 交付验收报告</title></head>
<body>
  <section>
    <h2>一、功能改动与对用户的意义</h2>
    <table>
      <thead><tr><th>功能</th><th>说明</th><th>对用户的意义</th><th>红框截图</th></tr></thead>
      <tbody>
        <tr data-connection-state="connected"><td>登录引导</td><td>支持 Google 与 GitHub 登录</td><td>新用户一步即可上手</td><td><img src="${rowShots.f1}" alt="登录引导红框图" data-connection-state="connected" /></td></tr>
        <tr data-connection-state="${f2ConnectionState}"><td>连接态工作台</td><td>展示在线节点与任务</td><td>打开即可管理全部会话</td><td><img src="${rowShots.f2}" alt="工作台红框图" data-connection-state="${f2ConnectionState}" /></td></tr>
      </tbody>
    </table>
  </section>
  <section>
    <h2>二、文字文案与对用户的意义</h2>
    <table>
      <thead><tr><th>位置</th><th>文案</th><th>对用户的意义</th><th>截图</th></tr></thead>
      <tbody>
        <tr data-connection-state="connected"><td>加密提示</td><td>连接官方高速节点，端到端加密</td><td>明确数据安全边界</td><td><img src="${rowShots.c1}" alt="加密文案红框图" data-connection-state="connected" /></td></tr>
      </tbody>
    </table>
  </section>
  <section>
    <h2>三、按钮、控件与对用户的意义</h2>
    <table>
      <thead><tr><th>控件</th><th>交互</th><th>对用户的意义</th><th>红框特写</th></tr></thead>
      <tbody>
        <tr data-connection-state="connected"><td>双主登录按钮</td><td>点击发起授权与回调</td><td>减少输入负担</td><td><img src="${rowShots.b1}" alt="按钮红框图" data-connection-state="connected" /></td></tr>
      </tbody>
    </table>
  </section>
  <section>
    <h2>五、明暗双主题完整实机渲染验收截图</h2>
    <figure><img src="${lightShot}" alt="浅色主题完整实机截图" data-theme="light" /><figcaption>浅色模式</figcaption></figure>
    <figure><img src="${darkShot}" alt="深色主题完整实机截图" data-theme="dark" /><figcaption>深色模式</figcaption></figure>
  </section>
  ${captureManifest ? `<script type="application/json" id="report-capture-manifest">${JSON.stringify(captureManifest)}</script>` : ""}
  ${auditManifest ? `<script type="application/json" id="report-audit-manifest">${JSON.stringify(auditManifest)}</script>` : ""}
</body>
</html>`;
}

describe("report-gate.mjs anti-forgery enforcement", () => {
  test("decodeDataImagePayload extracts deterministic SHA-256 hashes from inline data URIs", () => {
    const a = decodeDataImagePayload("data:image/png;base64,iVBORw0KGgo=");
    const b = decodeDataImagePayload("data:image/png;base64,iVBORw0KGgo=");
    const c = decodeDataImagePayload("data:image/png;base64,AAAA");
    assert.ok(a && b && c);
    assert.equal(a.sha256, b.sha256);
    assert.notEqual(a.sha256, c.sha256);
    assert.equal(a.mime, "image/png");
    assert.equal(decodeDataImagePayload("https://pocket.example.com/a.png"), null);
  });

  test("rejects duplicate row screenshots, missing #e11d48 red boxes, blank/undersized shots, disconnected states, and <2 auditors in real Chromium", async () => {
    await withQaBrowser(undefined, async (send) => {
      const f1 = await makeCanvasShot(send, { bg: "#ffffff", seed: 1, redBox: true });
      const f2 = await makeCanvasShot(send, { bg: "#f8fafc", seed: 2, redBox: true });
      const c1 = await makeCanvasShot(send, { bg: "#ffffff", seed: 3, redBox: true });
      const b1 = await makeCanvasShot(send, { bg: "#f8fafc", seed: 4, redBox: true });
      const lightShot = await makeCanvasShot(send, { bg: "#ffffff", seed: 5, redBox: false });
      const darkShot = await makeCanvasShot(send, { bg: "#0f172a", seed: 6, redBox: false });

      const noRedBox = await makeCanvasShot(send, { bg: "#ffffff", seed: 7, redBox: false });
      const blankSolid = await makeCanvasShot(send, { bg: "#e2e8f0", seed: 8, redBox: false, solidOnly: true });
      const undersized = await makeCanvasShot(send, { width: 80, height: 50, bg: "#ffffff", seed: 9, redBox: true });

      const validCapture = {
        connectionState: "connected",
        disconnectedPlaceholders: 0,
        items: [
          { id: "f1", label: "登录引导", connected: true, disconnectedPlaceholder: false, emptyShellDetected: false },
          { id: "f2", label: "连接态工作台", connected: true, disconnectedPlaceholder: false, emptyShellDetected: false },
        ],
      };
      const validAudit = {
        authorId: "b32-onboarding-bench-dev",
        auditors: [
          { id: "b32-cross-qa-1", verdict: "PASS" },
          { id: "b32-cross-qa-2", verdict: "PASS" },
        ],
      };

      // 1. Genuine report with unique SHA-256 red-box shots, connected manifest, and 2 independent passing auditors PASSES.
      const validHtml = buildReportHtml({
        rowShots: { f1, f2, c1, b1 },
        lightShot,
        darkShot,
        captureManifest: validCapture,
        auditManifest: validAudit,
      });
      checkReportSource("docs/reports/v0.3.46-beta.32-delivery-report.html", validHtml);
      const validEv = await inspectReport(send, validHtml);
      const summary = assertReportEvidence(validEv, { requireAudit: true });
      assert.equal(summary.uniqueTableHashes, 4);
      assert.equal(summary.auditResult.auditorCount, 2);

      // 2. Duplicate image reused across Section 1 and Section 3 MUST FAIL!
      const dupHtml = buildReportHtml({
        rowShots: { f1, f2, c1, b1: f1 },
        lightShot,
        darkShot,
        captureManifest: validCapture,
        auditManifest: validAudit,
      });
      await assert.rejects(
        async () => assertReportEvidence(await inspectReport(send, dupHtml), { requireAudit: true }),
        /Duplicate screenshot SHA-256/i,
      );

      // 3. Reusing an overview image inside a table row MUST FAIL!
      const dupOverviewHtml = buildReportHtml({
        rowShots: { f1, f2, c1, b1: lightShot },
        lightShot,
        darkShot,
        captureManifest: validCapture,
        auditManifest: validAudit,
      });
      await assert.rejects(
        async () => assertReportEvidence(await inspectReport(send, dupOverviewHtml), { requireAudit: true }),
        /Duplicate screenshot|Missing #e11d48 red-box/i,
      );

      // 4. Table-row screenshot without `#e11d48` red-box pixels MUST FAIL!
      const noRedHtml = buildReportHtml({
        rowShots: { f1, f2: noRedBox, c1, b1 },
        lightShot,
        darkShot,
        captureManifest: validCapture,
        auditManifest: validAudit,
      });
      await assert.rejects(
        async () => assertReportEvidence(await inspectReport(send, noRedHtml), { requireAudit: true }),
        /Missing #e11d48 red-box/i,
      );

      // 5. Solid-color / blank empty canvas MUST FAIL!
      const blankHtml = buildReportHtml({
        rowShots: { f1, f2: blankSolid, c1, b1 },
        lightShot,
        darkShot,
        captureManifest: validCapture,
        auditManifest: validAudit,
      });
      await assert.rejects(
        async () => assertReportEvidence(await inspectReport(send, blankHtml), { requireAudit: true }),
        /Broken or blank|Blank or solid-color/i,
      );

      // 6. Undersized placeholder image MUST FAIL!
      const tinyHtml = buildReportHtml({
        rowShots: { f1, f2: undersized, c1, b1 },
        lightShot,
        darkShot,
        captureManifest: validCapture,
        auditManifest: validAudit,
      });
      await assert.rejects(
        async () => assertReportEvidence(await inspectReport(send, tinyHtml), { requireAudit: true }),
        /Undersized screenshot/i,
      );

      // 7. Disconnected state on row or capture manifest MUST FAIL!
      const discRowHtml = buildReportHtml({
        rowShots: { f1, f2, c1, b1 },
        lightShot,
        darkShot,
        captureManifest: validCapture,
        auditManifest: validAudit,
        f2ConnectionState: "disconnected",
      });
      await assert.rejects(
        async () => assertReportEvidence(await inspectReport(send, discRowHtml), { requireAudit: true }),
        /Disconnected or empty-shell/i,
      );

      const discManifestHtml = buildReportHtml({
        rowShots: { f1, f2, c1, b1 },
        lightShot,
        darkShot,
        captureManifest: { ...validCapture, connectionState: "disconnected", disconnectedPlaceholders: 1 },
        auditManifest: validAudit,
      });
      await assert.rejects(
        async () => assertReportEvidence(await inspectReport(send, discManifestHtml), { requireAudit: true }),
        /not in connected state/i,
      );

      // 8. Independent cross-audit checks: <2 auditors, duplicate auditor, and author self-certification MUST FAIL!
      for (const badAudit of [
        { authorId: "dev", auditors: [{ id: "qa-1", verdict: "PASS" }] },
        { authorId: "dev", auditors: [{ id: "qa-1", verdict: "PASS" }, { id: "qa-1", verdict: "PASS" }] },
        { authorId: "dev", auditors: [{ id: "dev", verdict: "PASS" }, { id: "qa-2", verdict: "PASS" }] },
        { authorId: "dev", auditors: [{ id: "qa-1", verdict: "PASS" }, { id: "qa-2", verdict: "FAIL" }] },
      ]) {
        const badAuditHtml = buildReportHtml({
          rowShots: { f1, f2, c1, b1 },
          lightShot,
          darkShot,
          captureManifest: validCapture,
          auditManifest: badAudit,
        });
        await assert.rejects(
          async () => assertReportEvidence(await inspectReport(send, badAuditHtml), { requireAudit: true }),
          /auditor|self-certify/i,
        );
      }

      // 9. Missing audit manifest when requireAudit=true MUST FAIL!
      const noAuditHtml = buildReportHtml({
        rowShots: { f1, f2, c1, b1 },
        lightShot,
        darkShot,
        captureManifest: validCapture,
        auditManifest: null,
      });
      await assert.rejects(
        async () => assertReportEvidence(await inspectReport(send, noAuditHtml), { requireAudit: true }),
        /cross-audit metadata missing/i,
      );

      // 10. Anti-bypass: wrapping Tables 1-3 in <div class="sec"> (no <section>) MUST STILL enforce SHA-256 dedup & #e11d48 red-box!
      const divWrappedDupHtml = dupHtml.replace(/<section>/g, '<div class="sec">').replace(/<\/section>/g, "</div>");
      await assert.rejects(
        async () => assertReportEvidence(await inspectReport(send, divWrappedDupHtml), { requireAudit: true }),
        /Duplicate screenshot SHA-256/i,
      );
      const divWrappedNoRedHtml = noRedHtml.replace(/<section>/g, '<div class="sec">').replace(/<\/section>/g, "</div>");
      await assert.rejects(
        async () => assertReportEvidence(await inspectReport(send, divWrappedNoRedHtml), { requireAudit: true }),
        /Missing #e11d48 red-box/i,
      );

      // 11. Anti-bypass: corrupted JSON in capture or audit manifest MUST FAIL CLOSED (never silently pass)!
      const badCaptureJsonHtml = validHtml.replace(
        /<script type="application\/json" id="report-capture-manifest">[\s\S]*?<\/script>/,
        '<script type="application/json" id="report-capture-manifest">{broken-json</script>',
      );
      await assert.rejects(
        async () => assertReportEvidence(await inspectReport(send, badCaptureJsonHtml), { requireAudit: true }),
        /Malformed JSON in report-capture-manifest/i,
      );
      const badAuditJsonHtml = validHtml.replace(
        /<script type="application\/json" id="report-audit-manifest">[\s\S]*?<\/script>/,
        '<script type="application/json" id="report-audit-manifest">{broken-json</script>',
      );
      await assert.rejects(
        async () => assertReportEvidence(await inspectReport(send, badAuditJsonHtml), { requireAudit: false }),
        /Malformed JSON in report-audit-manifest/i,
      );
    });
  });
});

describe("product-scorecard.mjs 100% honest zero-inflation & deterministic D7 coverage", () => {
  test("never inflates total score via 95% denominator normalization and caps Grade at C when any dimension is unmeasured", () => {
    const dimsWithD7Skipped = DIMENSION_SPECS.map((spec) =>
      spec.id === "D7"
        ? { ...spec, status: "skipped", score: null, keyMetrics: "skipped", primaryDeduction: "未测 D7", subMetrics: [] }
        : {
            ...spec,
            status: "measured",
            score: spec.id === "D1" ? 80 : 90,
            keyMetrics: "ok",
            primaryDeduction: "无",
            subMetrics: [],
          },
    );

    const honest = computeHonestComposite(dimsWithD7Skipped);
    // Strict /100 denominator: (20*80 + 75*90 + 5*0) / 100 = 83.50 (NOT inflated 87.89!)
    assert.equal(honest.score, 83.5);
    assert.equal(honest.normalized, false);
    assert.equal(honest.incomplete, true);
    assert.equal(honest.unmeasuredPenaltyPoints, 5);
    assert.equal(honest.grade, INCOMPLETE_MAX_GRADE);
    assert.equal(honest.gradeCapped, true);
    assert.deepEqual(honest.skippedIds, ["D7"]);

    // Even 100/100 on 6 dimensions with D7 missing MUST stay capped at C (never S/A/B)!
    const sixPerfectOneSkipped = DIMENSION_SPECS.map((spec) =>
      spec.id === "D7"
        ? { ...spec, status: "skipped", score: null, keyMetrics: "skipped", primaryDeduction: "未测", subMetrics: [] }
        : { ...spec, status: "measured", score: 100, keyMetrics: "100", primaryDeduction: "无", subMetrics: [] },
    );
    const capped = computeHonestComposite(sixPerfectOneSkipped);
    assert.equal(capped.score, 95);
    assert.equal(capped.grade, "C");
    assert.equal(capped.uncappedGrade, "S");
    assert.equal(capped.gradeCapped, true);

    // Full 7/7 measured run receives full uncapped Grade.
    const allSeven = DIMENSION_SPECS.map((spec) => ({
      ...spec,
      status: "measured",
      score: 90,
      keyMetrics: "90",
      primaryDeduction: "无",
      subMetrics: [],
    }));
    const full = computeHonestComposite(allSeven);
    assert.equal(full.score, 90);
    assert.equal(full.incomplete, false);
    assert.equal(full.gradeCapped, false);
    assert.equal(full.grade, "A");
  });

  test("emits exact low-dimension root-cause & headroom inventory in JSON, Markdown, and HTML reports", () => {
    const dimensions = DIMENSION_SPECS.map((spec) => {
      if (spec.id === "D1") {
        return {
          ...spec,
          status: "measured",
          score: 68,
          keyMetrics: "LongTask 9",
          primaryDeduction: "Chrome Trace 长任务 (9 次)",
          subMetrics: [
            {
              id: "trace_long_tasks",
              label: "Chrome Trace 长任务 (>50ms)",
              weight: 50,
              measured: 9,
              measuredDisplay: "9 次",
              targetDisplay: "0 次",
              score: 40,
              recommendation: "拆解长脚本与同步布局",
            },
            {
              id: "desktop_fps",
              label: "渲染帧率",
              weight: 50,
              measured: 54,
              measuredDisplay: "54 fps",
              targetDisplay: ">= 55 fps",
              score: 96,
              recommendation: "保持纯合成动画",
            },
          ],
        };
      }
      if (spec.id === "D5") {
        return {
          ...spec,
          status: "measured",
          score: 67.1,
          keyMetrics: "253 巨石",
          primaryDeduction: "超限行数过高",
          subMetrics: [
            {
              id: "arch_excess_lines",
              label: "超 800 行巨石超限行数",
              weight: 100,
              measured: 180000,
              measuredDisplay: "180,000 行",
              targetDisplay: "0 行",
              score: 55,
              recommendation: "拆分巨石文件",
            },
          ],
        };
      }
      return { ...spec, status: "measured", score: 94, keyMetrics: "ok", primaryDeduction: "无", subMetrics: [] };
    });

    const card = assembleScorecard({ version: "v0.3.46-beta.32", commit: "abcdef123456", branch: "main", dimensions });
    assert.equal(card.composite.incomplete, false);
    const low = buildLowDimensionRootCauses(dimensions, card.composite, 85);
    assert.equal(low.length, 2);
    assert.deepEqual(low.map((x) => x.dimensionId), ["D1", "D5"]);
    assert.equal(low[0].rootCauses.length, 1);
    assert.equal(low[0].rootCauses[0].metricId, "trace_long_tasks");

    const md = renderMarkdownReport(card);
    assert.match(md, /低分维度精确根因与提分空间清单/);
    assert.match(md, /Chrome Trace 长任务/);
    assert.match(md, /7 维全实测/);

    const htmlFrag = renderHtmlCardFragment(card);
    assert.match(htmlFrag, /低分维度精确根因与提分空间清单/);
    assert.match(htmlFrag, /7 维全实测，零归一化虚高/);
  });

  test("executes real deterministic local D7 AI benchmarks so D7 is measured instead of skipped", () => {
    const d7Audit = auditAiBenchmark(REPO_ROOT, { runDeterministicLocal: true, withAiBench: false });
    assert.equal(d7Audit.status, "measured");
    assert.equal(d7Audit.source, "deterministic-local");
    assert.equal(d7Audit.total, 4);
    assert.equal(d7Audit.passed, 4);
    assert.equal(d7Audit.passRatePct, 100);

    const d7Dim = evaluateD7AiBenchmark(d7Audit);
    assert.equal(d7Dim.status, "measured");
    assert.equal(d7Dim.score, 100);
  });
});
