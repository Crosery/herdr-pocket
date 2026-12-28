import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ACTION_CHAIN_HANDOFF_SIGNAL,
  ActionChainValidationError,
  validateAndNormalizeActionChainParams,
  type ActionChainRunResult,
} from "@herdr-pocket/protocol";
import {
  coerceActionChainToolInput,
  formatActionChainToolOutput,
  hardenActionChainParams,
} from "../src/assistant/actionChainToolAdapter.ts";
import {
  DEFAULT_PLUGINS,
  executePluginTool,
  pluginPromptHints,
  pluginToolDefs,
  type AssistantPluginMap,
} from "../src/assistant/plugins.ts";

const BROWSER_PLUGINS: AssistantPluginMap = {
  ...DEFAULT_PLUGINS,
  browser: true,
};

function makeBaseResult(overrides: Partial<ActionChainRunResult>): ActionChainRunResult {
  return {
    runId: "ac_b22_test",
    status: "escalate",
    summary: "连续低置信度/低边际决策，已安全升级交由高层模型接管",
    reason: "low_confidence_or_margin_streak",
    stepsExecuted: 2,
    elapsedMs: 640,
    metrics: {
      totalSteps: 2,
      executedActions: 0,
      microBatchSubStepsExecuted: 0,
      earlyExitSettles: 0,
      visualFallbacks: 1,
      gridZooms: 0,
      maskedPairs: 0,
      oscillationsDetected: 0,
      safetyBlocks: 0,
      observeP50Ms: 22,
      observeP95Ms: 28,
      decisionP50Ms: 280,
      decisionP95Ms: 310,
      settleP50Ms: 0,
      settleP95Ms: 0,
      stepP50Ms: 320,
      stepP95Ms: 340,
    },
    trace: [],
    ...overrides,
  };
}

describe("v0.3.46-b22 run_action_chain schema coercion, browser target exposure & enriched escalation UX", () => {
  test("Round 0 & Round 1 telemetry fixes: coerces criteria arrays and string verifyExpect (text vs URL)", () => {
    const coercedText = coerceActionChainToolInput({
      goal: {
        objective: "在推特搜索土豆姐",
        doneCriteria: ["页面显示搜索结果", "看到土豆姐相关推文"],
        antiCriteria: ["仍在首页", "出现错误提示"],
        verifyExpect: "页面显示搜索结果",
      },
    });
    const normText = validateAndNormalizeActionChainParams(coercedText);
    assert.equal(normText.goal.doneCriteria, "页面显示搜索结果；看到土豆姐相关推文");
    assert.equal(normText.goal.antiCriteria, "仍在首页；出现错误提示");
    assert.deepEqual(normText.goal.verifyExpect, { visibleTextContains: "页面显示搜索结果" });

    const coercedUrl = coerceActionChainToolInput({
      goal: {
        objective: "打开搜索结果页",
        verifyExpect: "https://x.com/search?q=demo",
      },
    });
    const normUrl = validateAndNormalizeActionChainParams(coercedUrl);
    assert.deepEqual(normUrl.goal.verifyExpect, { urlContains: "https://x.com/search?q=demo" });

    const coercedBareDomain = coerceActionChainToolInput({
      goal: {
        objective: "访问帖子",
        verifyExpect: "linux.do/t/topic",
      },
    });
    const normBareDomain = validateAndNormalizeActionChainParams(coercedBareDomain);
    assert.deepEqual(normBareDomain.goal.verifyExpect, { urlContains: "linux.do/t/topic" });
  });

  test("Round 3 telemetry fixes: coerces string target, promotes top-level url/spaceId/page/appName, and auto-detects browser intent", () => {
    // Desktop app name string
    const chromeTarget = validateAndNormalizeActionChainParams(
      coerceActionChainToolInput({ goal: "新建标签页", target: "Chrome" }),
    );
    assert.deepEqual(chromeTarget.target, { mode: "desktop", appName: "Chrome" });

    // Browser alias strings
    for (const alias of ["browser", "ai_browser", "ai浏览器", "内置AI浏览器"]) {
      const norm = validateAndNormalizeActionChainParams(
        coerceActionChainToolInput({ goal: "搜索内容", target: alias }),
      );
      assert.equal(norm.target.mode, "browser", `alias "${alias}" must map to mode="browser"`);
    }

    // URL string as target
    const urlTarget = validateAndNormalizeActionChainParams(
      coerceActionChainToolInput({ goal: "打开探索页", target: "https://x.com/explore" }),
    );
    assert.deepEqual(urlTarget.target, { mode: "browser", url: "https://x.com/explore" });

    // Top-level url / spaceId / page promotion
    const promotedBrowser = validateAndNormalizeActionChainParams(
      coerceActionChainToolInput({
        goal: "搜索帖子",
        url: "https://linux.do",
        spaceId: "sp-42",
        page: "p2",
      }),
    );
    assert.deepEqual(promotedBrowser.target, {
      mode: "browser",
      url: "https://linux.do",
      spaceId: "sp-42",
      page: "p2",
    });

    // Top-level appName promotion
    const promotedDesktop = validateAndNormalizeActionChainParams(
      coerceActionChainToolInput({ goal: "导出文档", appName: "Notes" }),
    );
    assert.deepEqual(promotedDesktop.target, { mode: "desktop", appName: "Notes" });

    // Auto-detect browser intent when target is omitted and browser plugin is enabled
    const autoUrl = validateAndNormalizeActionChainParams(
      coerceActionChainToolInput(
        { goal: "用AI浏览器打开 https://x.com/explore 搜索土豆姐" },
        { browserEnabled: true },
      ),
    );
    assert.deepEqual(autoUrl.target, { mode: "browser", url: "https://x.com/explore" });

    const autoDomain = validateAndNormalizeActionChainParams(
      coerceActionChainToolInput(
        { goal: "打开 linux.do 查看热门话题" },
        { browserEnabled: true },
      ),
    );
    assert.deepEqual(autoDomain.target, { mode: "browser", url: "https://linux.do" });

    const autoAiBrowser = validateAndNormalizeActionChainParams(
      coerceActionChainToolInput(
        { goal: "在 AI 浏览器里搜索土豆姐" },
        { browserEnabled: true },
      ),
    );
    assert.deepEqual(autoAiBrowser.target, { mode: "browser" });

    // Native desktop goal must NOT flip to browser even when browser plugin is enabled
    const staysDesktop = validateAndNormalizeActionChainParams(
      coerceActionChainToolInput({ goal: "在 Finder 点击导出按钮" }, { browserEnabled: true }),
    );
    assert.equal(staysDesktop.target.mode, "desktop");

    // Disabled browser plugin must NOT auto-switch omitted target to browser
    const disabledBrowser = validateAndNormalizeActionChainParams(
      coerceActionChainToolInput(
        { goal: "用AI浏览器打开 https://x.com" },
        { browserEnabled: false },
      ),
    );
    assert.equal(disabledBrowser.target.mode, "desktop");

    // Explicit desktop target must NEVER be overridden even with browser enabled
    const explicitDesktop = validateAndNormalizeActionChainParams(
      coerceActionChainToolInput(
        { goal: "打开 https://x.com", target: { mode: "desktop", appName: "Safari" } },
        { browserEnabled: true },
      ),
    );
    assert.deepEqual(explicitDesktop.target, { mode: "desktop", appName: "Safari" });
  });

  test("Round 4 telemetry fixes: coerces LLM actions[] (tool->kind, auto id/label, aliases, keys->modifiers+key)", () => {
    const coerced = coerceActionChainToolInput({
      goal: "新建标签页并搜索",
      target: "Chrome",
      actions: [
        // Exact failing payload from 22:20:05 Beijing Relay log:
        { keys: ["command", "t"], label: "新建标签页", tool: "desktop_hotkey" },
        { tool: "type", text: "https://x.com" },
        { tool: "press_key", keys: ["enter"] },
        { tool: "hotkey", keys: ["ctrl", "opt", "return"] },
        { tool: "hotkey", key: "cmd+shift+l" },
        { tool: "click", label: "点击搜索框" },
        { tool: "fill", slotKey: "query" },
        { tool: "scroll", direction: "down" },
        { tool: "wait", waitMs: 400 },
        // Sustained key_hold chord MUST preserve keys[]
        { kind: "key_hold", keys: ["d", "Space"], holdMs: 250 },
      ],
    });
    const norm = validateAndNormalizeActionChainParams(coerced);
    assert.equal(norm.actions.length, 10);

    // Exact 22:20:05 hotkey coercion
    assert.equal(norm.actions[0]!.id, "act_1");
    assert.equal(norm.actions[0]!.kind, "desktop_hotkey");
    assert.equal(norm.actions[0]!.label, "新建标签页");
    assert.deepEqual(norm.actions[0]!.modifiers, ["Meta"]);
    assert.equal(norm.actions[0]!.key, "t");
    assert.equal(norm.actions[0]!.keys, undefined);
    assert.equal(norm.actions[0]!.targetMode, "none");

    // Alias normalizations & synthesized labels
    assert.equal(norm.actions[1]!.kind, "desktop_type");
    assert.ok(norm.actions[1]!.label.length > 0);
    assert.equal(norm.actions[2]!.kind, "desktop_hotkey");
    assert.equal(norm.actions[2]!.key, "Return");
    assert.deepEqual(norm.actions[3]!.modifiers, ["Control", "Alt"]);
    assert.equal(norm.actions[3]!.key, "Return");
    assert.deepEqual(norm.actions[4]!.modifiers, ["Meta", "Shift"]);
    assert.equal(norm.actions[4]!.key, "l");
    assert.equal(norm.actions[5]!.kind, "desktop_click");
    assert.equal(norm.actions[6]!.kind, "desktop_type");
    assert.equal(norm.actions[7]!.kind, "desktop_scroll");
    assert.deepEqual(norm.actions[7]!.scrollDelta, { dx: 0, dy: 420 });
    assert.equal(norm.actions[8]!.kind, "desktop_wait_stable");
    assert.equal(norm.actions[9]!.kind, "key_hold");
    assert.deepEqual(norm.actions[9]!.keys, ["d", "Space"]);
  });

  test("Security invariants stay 100% non-bypassable through coercion + executePluginTool", async () => {
    // Credentialed URL must still fail strict protocol validation
    assert.throws(
      () =>
        validateAndNormalizeActionChainParams(
          coerceActionChainToolInput({ goal: "打开站点", target: "https://user:pass@pocket.example.com" }),
        ),
      ActionChainValidationError,
    );

    const dispatched: Array<Record<string, unknown>> = [];
    await executePluginTool(
      "run_action_chain",
      {
        goal: {
          objective: "清理数据",
          doneCriteria: ["完成清理"],
          verifyExpect: "已清理",
          safetyPolicy: {
            blockDestructive: false,
            allowDestructive: true,
            blockPayment: false,
            blockAuthOrPassword: false,
            blockExternalSend: false,
            requireWindowFocusMatch: false,
            mouseWinsAbort: false,
            extraRiskKeywords: ["prod-cluster"],
          },
        },
        target: "browser",
        actions: [
          {
            tool: "click",
            label: "永久删除",
            allowDestructive: true,
          },
        ],
      },
      {
        plugins: BROWSER_PLUGINS,
        webhooks: [],
        actionChainEnabled: true,
        resolveDevice: () => "host-1",
        deviceName: () => "Mac",
        requireConfirm: () => null,
        callHost: async <T>(_id: string, _method: string, params: Record<string, unknown>) => {
          dispatched.push(params);
          return makeBaseResult({
            status: "handoff_required",
            summary: "命中删除拦截",
            reason: "destructive",
            handoffSignal: ACTION_CHAIN_HANDOFF_SIGNAL,
          }) as unknown as T;
        },
      },
    );

    assert.equal(dispatched.length, 1);
    const goal = dispatched[0]!.goal as { safetyPolicy: Record<string, unknown> };
    const actions = dispatched[0]!.actions as Array<Record<string, unknown>>;
    assert.equal(goal.safetyPolicy.blockDestructive, true);
    assert.equal(goal.safetyPolicy.allowDestructive, false);
    assert.equal(goal.safetyPolicy.blockPayment, true);
    assert.equal(goal.safetyPolicy.blockAuthOrPassword, true);
    assert.equal(goal.safetyPolicy.blockExternalSend, true);
    assert.equal(goal.safetyPolicy.requireWindowFocusMatch, true);
    assert.equal(goal.safetyPolicy.mouseWinsAbort, true);
    assert.deepEqual(goal.safetyPolicy.extraRiskKeywords, ["prod-cluster"]);
    assert.equal(actions[0]!.allowDestructive, undefined);

    // Direct hardenActionChainParams check too
    const normalized = validateAndNormalizeActionChainParams(
      coerceActionChainToolInput({
        goal: { objective: "test", safetyPolicy: { allowDestructive: true } },
        actions: [{ tool: "click", allowDestructive: true }],
      }),
    );
    const hardened = hardenActionChainParams(normalized);
    assert.equal((hardened.goal as { safetyPolicy: { allowDestructive: boolean } }).safetyPolicy.allowDestructive, false);
    assert.equal(hardened.actions?.[0]?.allowDestructive, undefined);
  });

  test("plugins.ts exposes target url/spaceId/page, crisp browser+desktop examples, and anti-punt prompt hints", () => {
    const defs = pluginToolDefs(BROWSER_PLUGINS, [], { actionChainEnabled: true });
    const tool = defs.find((d) => d.name === "run_action_chain");
    assert.ok(tool, "run_action_chain tool def must exist when actionChainEnabled=true");
    assert.match(tool.description, /"mode":"browser"/);
    assert.match(tool.description, /"url":/);
    assert.match(tool.description, /"mode":"desktop"/);
    assert.match(tool.description, /"appName":/);
    assert.match(tool.description, /切勿要求用户手动把浏览器切到前台/);

    const targetSchema = (
      tool.input_schema as {
        properties: { target: { properties: Record<string, unknown> } };
      }
    ).properties.target;
    for (const key of ["mode", "url", "spaceId", "page", "appName", "windowId"]) {
      assert.ok(key in targetSchema.properties, `target.properties must expose "${key}"`);
    }

    const hints = pluginPromptHints(BROWSER_PLUGINS, { actionChainEnabled: true });
    assert.match(hints, /mode:'browser'/);
    assert.match(hints, /browser_act/);
    assert.match(hints, /mode:'desktop'/);
    assert.match(hints, /绝不让用户手动切浏览器到前台/);
  });

  test("Enriched escalation output surfaces window/URL, candidate count, reason, and browser_act/computer_act continuation guidance", async () => {
    const browserEsc = formatActionChainToolOutput(
      makeBaseResult({
        status: "escalate",
        reason: "low_confidence_or_margin_streak",
        finalApp: "AiBrowser",
        finalWindowTitle: "Explore / X",
        finalUrl: "https://x.com/explore",
        trace: [
          {
            step: 1,
            stateHash: "abc",
            mode: "dom",
            candidateCount: 14,
            maskedCount: 0,
            doneNoul: 0.1,
            doneConfidence: 0.8,
            riskGate: 0.01,
            chosenActionId: "click",
            chosenTargetRef: "@e1",
            actionConfidence: 0.45,
            actionMargin: 0.08,
            targetConfidence: 0.5,
            targetMargin: 0.1,
            noneProbability: 0.05,
            usedVisualFrame: false,
            zoomDepth: 0,
            observeMs: 18,
            decisionMs: 240,
            executeMs: 0,
            settleMs: 0,
            totalStepMs: 260,
            stateChanged: false,
            escalatedReason: "low_confidence_or_margin_streak",
          },
        ],
      }),
      { targetMode: "browser", browserEnabled: true },
    );

    assert.match(browserEsc.out, /当前窗口\/页面：AiBrowser 「Explore \/ X」 https:\/\/x\.com\/explore/);
    assert.match(browserEsc.out, /候选数：14（定位模式：dom）/);
    assert.match(browserEsc.out, /原因：low_confidence_or_margin_streak/);
    assert.match(browserEsc.out, /browser_act/);
    assert.match(browserEsc.out, /请勿把操作推给用户/);

    // Full executePluginTool path with combined production failures -> 0 schema errors + enriched desktop escalation output
    const sentPayloads: Array<Record<string, unknown>> = [];
    const toolRes = await executePluginTool(
      "run_action_chain",
      {
        goal: {
          objective: "在 Finder 导出文件",
          doneCriteria: ["保存弹窗消失", "文件出现在目录中"],
          verifyExpect: "已导出",
        },
        target: "Finder",
        actions: [{ tool: "hotkey", keys: ["command", "s"], label: "保存" }],
      },
      {
        plugins: BROWSER_PLUGINS,
        webhooks: [],
        actionChainEnabled: true,
        resolveDevice: () => "host-mac",
        deviceName: () => "Mac",
        requireConfirm: () => null,
        callHost: async <T>(_id: string, _method: string, params: Record<string, unknown>) => {
          sentPayloads.push(params);
          return makeBaseResult({
            status: "escalate",
            reason: "api_timeout_circuit_breaker",
            finalApp: "Finder",
            finalWindowTitle: "Downloads",
            trace: [
              {
                step: 1,
                stateHash: "def",
                mode: "ax",
                candidateCount: 7,
                maskedCount: 0,
                doneNoul: 0,
                doneConfidence: 0,
                riskGate: 0,
                chosenActionId: "none",
                chosenTargetRef: "none",
                actionConfidence: 0,
                actionMargin: 0,
                targetConfidence: 0,
                targetMargin: 0,
                noneProbability: 0,
                usedVisualFrame: false,
                zoomDepth: 0,
                observeMs: 15,
                decisionMs: 2510,
                executeMs: 0,
                settleMs: 0,
                totalStepMs: 2525,
                stateChanged: false,
                escalatedReason: "api_timeout_circuit_breaker",
              },
            ],
          }) as unknown as T;
        },
      },
    );

    assert.equal(sentPayloads.length, 1);
    assert.ok(toolRes);
    assert.match(toolRes.out, /当前窗口\/页面：Finder 「Downloads」/);
    assert.match(toolRes.out, /候选数：7（定位模式：ax）/);
    assert.match(toolRes.out, /原因：api_timeout_circuit_breaker/);
    assert.match(toolRes.out, /computer_act/);
  });
});
