import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import ts from "typescript";
import { botModelToChat, collabBotHeader, type AssistantConfigView, type Device, type Notice } from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "export default '';" };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", shortCircuit: true, source: outputText };
  },
});

const { AssistantInlineProseNotice } = await import("../src/components/AssistantInlineProseNotice.tsx");
const { CollabBotModelControls, CollabModelFields, describeMainAssistantModel } = await import("../src/components/CollabBotModelControls.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { assistantConfigStore } = await import("../src/lib/assistant.ts");
const { liveStore } = await import("../src/lib/store.ts");

test("T-040: AssistantInlineProseNotice strips legacy persisted mangled DSML from notice body and details", () => {
  const legacyNotice: Notice = {
    id: "n-legacy-dsml",
    ts: Date.parse("2026-12-28T14:03:00Z"),
    kind: "finished",
    verdict: "stopped",
    agent: "mac-1/hc:vod",
    title: "Take over VOD dev · 停下了",
    body: '<｜DSML｜ calls <｜DSML｜ invoke name="readagent" <｜DSML｜ parame…',
    details:
      'ter name="agent" string="true"Agent 会话</｜DSML｜ parameter <｜DSML｜ parameter name="what" string="true"term</｜DSML｜ parameter <｜DSML｜ parameter name="lines" string="false"40</｜DSML｜ parameter </｜DSML｜ invoke </｜DSML｜ calls',
    presentation: "inline_prose",
    triageTier: 1,
  };

  const html = render(
    h(AssistantInlineProseNotice, {
      notice: legacyNotice,
      onOpenAgent: () => {},
      onOpenTask: () => {},
    }),
  );

  assert.doesNotMatch(html, /DSML|readagent|ter name=|string=&quot;true&quot;|parameter/i);
  assert.ok(html.includes("Take over VOD dev"), "anchor label should stay intact");
  assert.ok(html.includes("停下了"), "clean fallback verdict title should render instead of DSML garbage");
});

test("T-041: CollabBotModelControls and CollabModelFields display Main Assistant active ACP/cloud badge while preserving aria contract", () => {
  const prevCfg = assistantConfigStore.get();
  const prevLive = liveStore.get();
  const hostDev: Device = { id: "dev-mac", kind: "host", name: "主力 Mac", online: true, createdAt: 1, lastSeenAt: 1 };
  const acpCfg: AssistantConfigView = {
    rev: 1,
    name: "小羊",
    providers: [{ id: "p1", label: "主服务", protocol: "openai", baseUrl: "https://pocket.example.com/v1", hasKey: true }],
    models: [{ provider: "p1", model: "gpt-5.4", effort: "high" }],
    voice: { enabled: false, hasKey: false },
    executionMode: "acp",
    autoFailover: true,
    acp: { harness: "codebuddy", model: "deepseek-v4.1-flash", deviceId: "dev-mac", effort: "high" },
    edited: true,
    warnings: [],
  };

  try {
    const acpSummary = describeMainAssistantModel(acpCfg, { "dev-mac": hostDev });
    assert.ok(acpSummary);
    assert.equal(acpSummary.kind, "acp");
    assert.equal(acpSummary.modeLabel, "本地引擎 · ACP");
    assert.match(acpSummary.primaryLabel, /DeepSeek/i);
    assert.match(acpSummary.detail, /主力 Mac/);
    assert.match(acpSummary.detail, /自动容灾已开/);

    const cloudSummary = describeMainAssistantModel({ ...acpCfg, executionMode: "model" }, {});
    assert.ok(cloudSummary);
    assert.equal(cloudSummary.kind, "cloud");
    assert.equal(cloudSummary.modeLabel, "云端模型");
    assert.match(cloudSummary.detail, /主服务/);

    assistantConfigStore.set({ ...prevCfg, config: acpCfg, loaded: true });
    liveStore.set({ ...prevLive, devices: { "dev-mac": hostDev } });

    const followModel = botModelToChat({ executionMode: "follow_main", thinkingEffort: "default", enabled: true });
    const fieldsHtml = render(h(ToastProvider, null, h(CollabModelFields, { value: followModel, change: () => {} })));
    assert.ok(fieldsHtml.includes('data-testid="collab-follow-main-summary"'));
    assert.ok(fieldsHtml.includes("本地引擎 · ACP"));
    assert.ok(fieldsHtml.includes("主力 Mac"));
    assert.ok(fieldsHtml.includes("自动容灾已开"));
    assert.match(fieldsHtml, /默认沿用主助理当前设置/);

    const header = collabBotHeader({
      bot: { ...followModel, projectId: "tester", name: "测试" },
      chatModel: followModel,
      profile: { revision: "rev-1", memory: "", soul: "", notes: "", routines: [] },
    });
    const controlsHtml = render(h(ToastProvider, null, h(CollabBotModelControls, { settings: header, save: async () => {}, disabled: false })));
    assert.ok(controlsHtml.includes("切换助理模型，当前跟随主助理"), "aria-label contract must stay exact");
    assert.match(controlsHtml, /跟随主助理 · .*DeepSeek/i);
  } finally {
    assistantConfigStore.set(prevCfg);
    liveStore.set(prevLive);
  }
});
