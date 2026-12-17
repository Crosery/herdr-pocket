import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DEFAULT_PLUGINS,
  executePluginTool,
  isOwnerExplicitBrowserDelegation,
  pluginToolDefs,
} from "../src/assistant/plugins.ts";
import {
  createGoalLedger,
  evaluateStopHookGate,
  parseGoalModeRequest,
  recordGoalCheckpoint,
} from "../src/assistant/goalLoop.ts";

describe("Assistant browser_act anti-takeover guard & natural long-horizon goal activation", () => {
  test("browser_act tool schema never exposes human-only 'takeover' op to LLM and documents real taskSpace() API", () => {
    const defs = pluginToolDefs({ ...DEFAULT_PLUGINS, browser: true }, []);
    const actDef = defs.find((d) => d.name === "browser_act");
    assert.ok(actDef, "browser_act tool definition must exist");
    const opProp = (actDef.input_schema.properties as Record<string, { enum?: string[] }>).op;
    assert.ok(Array.isArray(opProp?.enum), "browser_act op enum must exist");
    assert.equal(
      opProp.enum.includes("takeover"),
      false,
      "browser_act enum must NOT expose human-only 'takeover' op (LLM misinterprets it and locks itself out)",
    );
    assert.equal(opProp.enum.includes("resume"), true);
    assert.equal(opProp.enum.includes("handoff"), true);

    const runDef = defs.find((d) => d.name === "browser_run");
    assert.ok(runDef, "browser_run tool definition must exist");
    assert.match(
      runDef.description,
      /await\s+taskSpace\(/,
      "browser_run description must show real async taskSpace(...) call instead of letting LLM guess taskSpace.pages()",
    );
  });

  test("executePluginTool hard-blocks op='takeover' without forwarding to hostd", async () => {
    let hostCalls = 0;
    const res = await executePluginTool(
      "browser_act",
      { op: "takeover", device: "home-mac", spaceId: "ai-2", reason: "继续操作" },
      {
        plugins: { ...DEFAULT_PLUGINS, browser: true },
        webhooks: [],
        resolveDevice: () => "home-mac",
        deviceName: () => "家里的 Mac",
        callHost: async () => {
          hostCalls += 1;
          return {} as never;
        },
        requireConfirm: () => null,
      },
    );
    assert.equal(hostCalls, 0, "takeover from assistant must NEVER reach hostd");
    assert.ok(res, "must return corrective guidance result");
    assert.match(res.out, /resume/);
    assert.match(res.out, /handoff/);
  });

  test("parseGoalModeRequest activates on natural Chinese long-horizon phrasing and ignores casual/negated messages", () => {
    for (const phrase of [
      "帮我长程去肝下云蓝色星原好不好，求你了",
      "持续执行直到把所有日常任务打完",
      "一直做到通关，不要中途停",
      "keep going until all tests pass",
    ]) {
      const req = parseGoalModeRequest(phrase);
      assert.equal(req.active, true, `expected goal mode active for: ${phrase}`);
      assert.ok(req.objective.length > 0);
    }

    for (const casual of [
      "今天天气怎么样",
      "帮我看下这台电脑的状态",
      "/goal/plan.md 这个文件在哪",
      "别长程了，先停下吧",
      "暂停，不要继续执行",
    ]) {
      const req = parseGoalModeRequest(casual);
      assert.equal(req.active, false, `expected goal mode inactive for: ${casual}`);
    }
  });

  test("evaluateStopHookGate rejects empty future-tense promises like '我就从这个新窗口接着肝'", () => {
    const ledger = createGoalLedger("帮我长程去肝下云蓝色星原", ["进入游戏并完成日常任务"]);
    recordGoalCheckpoint(ledger, {
      round: 1,
      tool: "browser_act",
      summary: "opened ai-3",
      ok: true,
      visualEffect: "changed",
    });
    const verdict = evaluateStopHookGate(
      ledger,
      "新浏览器已经起好了，登录状态也在，我就从这个新窗口接着肝。",
    );
    assert.equal(verdict.allowStop, false, "must block unexecuted promise stop");
    assert.ok(verdict.feedback && verdict.feedback.length > 0);
    assert.match(verdict.feedback, /禁止|继续调用工具|口头承诺/);
  });

  test("isOwnerExplicitBrowserDelegation recognizes natural Chinese grinding/operation delegation while respecting hands-off", () => {
    assert.equal(isOwnerExplicitBrowserDelegation("帮我长程去肝下云蓝色星原好不好，求你了"), true);
    assert.equal(isOwnerExplicitBrowserDelegation("你接着肝，把日常做完"), true);
    assert.equal(isOwnerExplicitBrowserDelegation("把浏览器交给你去操作"), true);
    assert.equal(isOwnerExplicitBrowserDelegation("别动，我自己来肝"), false);
  });
});
