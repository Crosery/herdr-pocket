import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  DEFAULT_MOBILE_LIVE_PLANNING_LABEL,
  formatMobileExecFooterPhase,
  formatMobileExecStepsSummary,
  formatMobileLiveElapsed,
  normalizeMobileLivePhaseLabel,
  resolveMobileAssistantTurnActive,
} from "../src/lib/mobileCompanion.ts";

interface NodeFsApi {
  readFileSync: (p: string, enc: "utf8") => string;
}

const nodeFs = (await import("node:fs")) as unknown as NodeFsApi;
const MOBILE_SRC_URL = new URL("../src/", import.meta.url);

function readMobileSource(relPath: string): string {
  return nodeFs.readFileSync(new URL(relPath, MOBILE_SRC_URL).pathname, "utf8");
}

describe("Mobile assistant live multi-step execution progress parity (compact stream viewport + footer)", () => {
  test("never shows past-tense '已执行' while isTurnActive=true during inter-step planning gap, and switches cleanly after finish", () => {
    const nineSteps = Array.from({ length: 9 }, (_, i) => `打开页面 #${i + 1}`);

    const gapSummary = formatMobileExecStepsSummary(nineSteps, {
      isTurnActive: true,
      runningTitle: null,
      busyLabel: "正在分析结果，规划下一步…",
      totalCount: 9,
    });
    assert.ok(!gapSummary.includes("已执行"), `Active gap must NEVER say '已执行': got "${gapSummary}"`);
    assert.equal(gapSummary, "已调用工具，正在思考下一步 · 正在分析结果，规划下一步…");

    const fallbackGapSummary = formatMobileExecStepsSummary(nineSteps, {
      isTurnActive: true,
      runningTitle: null,
      busyLabel: null,
      totalCount: 9,
    });
    assert.equal(fallbackGapSummary, `已调用工具，正在思考下一步 · ${DEFAULT_MOBILE_LIVE_PLANNING_LABEL}`);

    const runningSummary = formatMobileExecStepsSummary(nineSteps, {
      isTurnActive: true,
      runningTitle: "读取商品详情",
      busyLabel: "正在读取商品详情…",
      totalCount: 10,
    });
    assert.equal(runningSummary, "正在调用工具 · 读取商品详情");

    const finishedSummary = formatMobileExecStepsSummary(nineSteps, {
      isTurnActive: false,
      runningTitle: null,
      busyLabel: null,
      totalCount: 9,
    });
    assert.equal(finishedSummary, "已执行 9 步 · 打开页面 #9");

    assert.equal(
      formatMobileExecFooterPhase({ isTurnActive: true, hasRunningStep: false, totalCount: 9, elapsedMs: 42_000 }),
      "深度推演中，用时 42s …",
    );
    assert.equal(
      formatMobileExecFooterPhase({ isTurnActive: true, hasRunningStep: true, totalCount: 10, elapsedMs: 65_000 }),
      "调用工具中，用时 1m 05s …",
    );
    assert.equal(
      formatMobileExecFooterPhase({ isTurnActive: false, hasRunningStep: false, totalCount: 19 }),
      "已完成，共 19 步",
    );
  });

  test("resolves active turn flags and elapsed formatting cleanly", () => {
    assert.equal(formatMobileLiveElapsed(0), "0s");
    assert.equal(formatMobileLiveElapsed(12_000), "12s");
    assert.equal(formatMobileLiveElapsed(65_000), "1m 05s");
    assert.equal(normalizeMobileLivePhaseLabel("在想"), DEFAULT_MOBILE_LIVE_PLANNING_LABEL);

    assert.equal(
      resolveMobileAssistantTurnActive({ role: "assistant", streaming: true }, { busy: false, isLatestPending: false }),
      true,
    );
    assert.equal(
      resolveMobileAssistantTurnActive({ role: "assistant", streaming: false }, { busy: true, isLatestPending: true }),
      true,
    );
    assert.equal(
      resolveMobileAssistantTurnActive({ role: "assistant", streaming: false }, { busy: false, isLatestPending: false }),
      false,
    );
    assert.equal(
      resolveMobileAssistantTurnActive({ role: "assistant", streaming: true, error: true }, { busy: true, isLatestPending: true }),
      false,
    );
  });

  test("Mobile index.tsx wires scrollable compact step viewport + isolated AssistantLiveElapsed leaf, and assistant.ts tracks streaming/traceSteps in isSameAssistantItem", () => {
    const indexSrc = readMobileSource("app/(tabs)/index.tsx");
    assert.match(indexSrc, /const AssistantLiveElapsed = memo\(/);
    assert.match(indexSrc, /AppState\.addEventListener\("change"/);
    assert.match(indexSrc, /深度推演中，用时 /);
    assert.match(indexSrc, /调用工具中，用时 /);
    assert.match(indexSrc, /scrollToEnd\(\{ animated: false \}\)/);

    const storeSrc = readMobileSource("lib/assistant.ts");
    assert.match(storeSrc, /Boolean\(a\.streaming\)\s*===\s*Boolean\(b\.streaming\)/);
    assert.match(storeSrc, /equalOptionalJson\(a\.traceSteps,\s*b\.traceSteps\)/);
  });
});
