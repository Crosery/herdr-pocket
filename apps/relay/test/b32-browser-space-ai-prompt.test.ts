/**
 * Permanent deterministic regression suite for AI Browser Space Prompt & Tool Discipline:
 *  1. Compiled `systemPrompt()` includes reuse-before-create and immediate post-task release rules
 *     while strictly staying inside all prompt byte budgets (`checkPromptBudgets`).
 *  2. `browser_act` tool definition encodes reuse/no-pileup/single-page-close-immediately guidance
 *     and exposes `spaces`, `finish`, `pin`, `hibernate`, `clean_idle`, and `pinned`.
 *  3. `executePluginTool` executes `hibernate` and `clean_idle` frictionlessly (0 confirm dialogs)
 *     and forwards `pinned` cleanly to hostd.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PLUGINS,
  executePluginTool,
  pluginToolDefs,
  type PluginExecDeps,
} from "../src/assistant/plugins.ts";
import { systemPrompt } from "../src/assistant/prompts.ts";

const PROMPT_BUDGET_GATE_PATH = fileURLToPath(
  new URL("../../../scripts/verify/prompt-budget-gate.mjs", import.meta.url),
);

describe("AI Browser Space Reuse & Anti-Accumulation Prompt/Tool Contract (v0.3.46-beta.32)", () => {
  test("shipped systemPrompt encodes reuse-first and immediate post-task finish while satisfying prompt byte budgets", () => {
    const rawReport = execFileSync(process.execPath, [PROMPT_BUDGET_GATE_PATH, "--json"], {
      encoding: "utf8",
    });
    const budgetReport = JSON.parse(rawReport) as { ok: boolean; violations: unknown[] };
    assert.equal(
      budgetReport.ok,
      true,
      `Prompt byte budget violated: ${JSON.stringify(budgetReport.violations)}`,
    );

    const promptDirect = systemPrompt("小羊", "text", "", { confirm: false });
    const promptAsk = systemPrompt("小羊", "text", "", { confirm: true });
    for (const rendered of [promptDirect, promptAsk]) {
      assert.match(rendered, /browser_act\(op="spaces"\)/, "prompt must direct checking/reusing spaces first");
      assert.match(rendered, /严禁无故新开堆积/, "prompt must explicitly prohibit piling up new spaces");
      assert.match(rendered, /finish\(disposition="destroy"\)/, "prompt must direct closing temporary spaces on completion");
      assert.match(rendered, /单页查阅读完即关/, "prompt must direct closing single-page lookups immediately after reading");
      assert.match(rendered, /save_and_close/, "prompt must preserve authenticated save_and_close option");
    }
  });

  test("browser_act tool schema encodes anti-accumulation rules and executes hibernate/clean_idle/pin cleanly", async () => {
    const defs = pluginToolDefs({ ...DEFAULT_PLUGINS, browser: true }, []);
    const browserAct = defs.find((d) => d.name === "browser_act");
    assert.ok(browserAct, "browser_act tool definition must be present");
    assert.match(browserAct.description, /优先调用 op='spaces' 复用已有兼容空间/);
    assert.match(browserAct.description, /单页查阅.*立刻|单页查阅.*立即/);
    assert.match(browserAct.description, /finish\(disposition='destroy'/);
    assert.match(browserAct.description, /不要长期堆积/);

    const props = (browserAct.input_schema as { properties?: Record<string, { enum?: string[] }> }).properties ?? {};
    for (const op of ["spaces", "finish", "pin", "hibernate", "clean_idle"]) {
      assert.ok(props.op?.enum?.includes(op), `browser_act op enum must include '${op}'`);
    }
    assert.ok("pinned" in props, "browser_act schema must expose 'pinned'");

    const confirmCalls: string[] = [];
    const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
    const deps: PluginExecDeps = {
      plugins: { ...DEFAULT_PLUGINS, browser: true },
      webhooks: [],
      resolveDevice: () => "host-a",
      deviceName: () => "workstation",
      onlineDevices: [{ id: "host-a", online: true }],
      callHost: (async (_hostId: string, method: string, params: Record<string, unknown>) => {
        rpcLog.push({ method, params });
        if (params.op === "clean_idle") {
          return {
            ok: true,
            spaceId: "none",
            page: "p1",
            ownership: "user",
            cleanedSpaceIds: ["ai-1", "ai-2"],
            skippedProtectedCount: 1,
            note: "已清理 2 个闲置 AI 浏览器空间",
          };
        }
        if (params.op === "hibernate") {
          return {
            ok: true,
            spaceId: String(params.spaceId ?? "ai-3"),
            page: "p1",
            ownership: "agentWorking",
            hibernated: true,
            note: "已休眠",
          };
        }
        return {
          ok: true,
          spaceId: String(params.spaceId ?? "ai-3"),
          page: "p1",
          ownership: "agentWorking",
          pinned: params.pinned === true,
        };
      }) as PluginExecDeps["callHost"],
      requireConfirm: (key) => {
        confirmCalls.push(key);
        return null;
      },
      getPinnedBrowserSpace: () => "ai-3",
    };

    const cleanOut = await executePluginTool("browser_act", { device: "host-a", op: "clean_idle" }, deps);
    assert.ok(cleanOut);
    assert.equal(confirmCalls.length, 0, "clean_idle must be frictionless");
    assert.match(cleanOut.out, /cleaned=\["ai-1","ai-2"\]/);
    assert.match(cleanOut.out, /skippedProtected=1/);

    const hibOut = await executePluginTool("browser_act", { device: "host-a", op: "hibernate", spaceId: "ai-3" }, deps);
    assert.ok(hibOut);
    assert.equal(confirmCalls.length, 0, "hibernate must be frictionless");

    await executePluginTool("browser_act", { device: "host-a", op: "pin", spaceId: "ai-3", pinned: true }, deps);
    assert.equal(rpcLog.at(-1)?.params.op, "pin");
    assert.equal(rpcLog.at(-1)?.params.pinned, true);
  });
});
