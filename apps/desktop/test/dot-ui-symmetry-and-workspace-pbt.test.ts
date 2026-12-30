import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  applyAssistantOnboarding,
  assistantActionError,
  assistantConfigStore,
  assistantStore,
  fetchAcpHarnesses,
  fetchAcpModels,
  fetchSideAssistantAudit,
  saveAssistantConfig,
} from "../src/lib/assistant.ts";
import { mockApi } from "../src/lib/mock.ts";
import { liveStore, settingsStore } from "../src/lib/store.ts";
import { createTaskCard, deleteTaskCard, taskBoardStore, updateTaskCard } from "../src/lib/taskBoardStore.ts";
import type { AssistantSpaceId } from "../src/components/AssistantInlineWorkspace.tsx";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const workspace = await import("../src/components/AssistantInlineWorkspace.tsx");
const stage = readFileSync(new URL("../src/components/PureAssistantStage.tsx", import.meta.url), "utf8");
const inline = readFileSync(new URL("../src/components/AssistantInlineWorkspace.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");
const presets = ["daily_memory_digest", "morning_briefing", "rss_source_digest"] as const;
const times = ["22:30", "09:30", "14:00"];
const originalFetch = globalThis.fetch;
const missing = () => Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
const active = () => taskBoardStore.get().tasks.filter(t => t.status !== "done" && t.sourceRef?.startsWith("preset:"));
const noop = () => {};

test.beforeEach(() => {
  settingsStore.set({ server: "https://pocket.example.com", deviceId: "first" });
  liveStore.set({ link: "idle", devices: {} });
  assistantConfigStore.set({ config: null });
  taskBoardStore.resetForTest();
  globalThis.fetch = async () => missing();
});
test.afterEach(() => { globalThis.fetch = originalFetch; });

test("old relay: a burst of identical 404s makes one real future calendar wake per preset, not a success placeholder", async () => {
  let requests = 0;
  globalThis.fetch = async () => { requests++; return new Response("Not Found", { status: 404 }); };
  await Promise.all(Array.from({ length: 256 }, () => applyAssistantOnboarding({ presets: [...presets, ...presets] })));
  assert.equal(requests, 1);
  assert.equal(active().length, 3);
  for (const [i, id] of presets.entries()) {
    const task = active().find(t => t.sourceRef === `preset:${id}`)!;
    assert.equal(task.source, "assistant");
    assert.equal(task.priority, "p2");
    assert.equal(task.scheduledTime, times[i]);
    assert.equal(task.triggerAssistant, true);
    assert.ok(task.triggerAt! > Date.now());
    assert.ok(task.goal && task.title);
  }
  assert.equal((await applyAssistantOnboarding({ presets: [...presets] })).seededTasks, 0);
  assert.equal(requests, 1);
  deleteTaskCard(active()[0]!.id);
  assert.equal((await applyAssistantOnboarding({ presets: [...presets] })).seededTasks, 1);
  assert.equal(active().length, 3);
});

test("a successful relay owns scheduling, partial old relays have quiet optional reads, auth/conflicts never replay", async () => {
  assert.deepEqual(await fetchSideAssistantAudit(), []);
  assert.deepEqual((await fetchAcpHarnesses()).harnesses, []);
  assert.deepEqual((await fetchAcpModels("cli")).models, []);
  globalThis.fetch = async () => Response.json({ error: "not found" });
  assert.deepEqual((await fetchAcpHarnesses()).harnesses, []);
  assert.deepEqual((await fetchAcpModels("cli")).models, []);
  for (const [status, code] of [[401, "unauthorized"], [409, "conflict"], [500, "internal"]] as const) {
    globalThis.fetch = async () => Response.json({ error: { code, message: status === 401 ? "not found" : "operation failed" } }, { status });
    await assert.rejects(applyAssistantOnboarding({ presets: [presets[0]] }));
  }
  globalThis.fetch = async () => Response.json({ config: mockApi.configView(), seededTasks: 1, existingPresets: [] });
  assert.equal((await applyAssistantOnboarding({ presets: [presets[0]] })).seededTasks, 1);
  assert.deepEqual(active(), []);
});

test("an outstanding 404 cannot seed a different pairing, even after switching away and back", async () => {
  const response = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  globalThis.fetch = async () => { entered.resolve(); return response.promise; };
  const attempt = applyAssistantOnboarding({ presets: [presets[1]] });
  await entered.promise;
  settingsStore.set({ deviceId: "second" });
  settingsStore.set({ deviceId: "first" });
  response.resolve(missing());
  await assert.rejects(attempt);
  assert.deepEqual(active(), []);
});

test("onboarding uses the versioned config API on old relays and late reads do not replace a saved connector", async () => {
  const config = { ...mockApi.configView(), rev: 7 };
  assistantConfigStore.set({ config });
  const writes: any[] = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/apply")) return missing();
    assert.ok(String(url).endsWith("/config"));
    const body = JSON.parse(String(init?.body));
    writes.push(body);
    return Response.json({ ...config, ...body, rev: body.rev + 1 });
  };
  await applyAssistantOnboarding({ presets: [presets[2]], executionMode: "acp", subAssistant: { enabled: false } });
  assert.equal(writes[0].rev, 7);
  assert.equal(writes[0].executionMode, "acp");
  assert.equal(writes[0].subAssistant.enabled, false);
  assert.equal(active().length, 1);
  const late = Promise.withResolvers<Response>();
  globalThis.fetch = async () => late.promise;
  const old = applyAssistantOnboarding({ presets: [presets[1]] });
  globalThis.fetch = async () => Response.json({ ...config, rev: 10, connectors: [{ id: "new", enabled: true }] });
  await saveAssistantConfig({ rev: 8, connectors: [] });
  late.resolve(Response.json({ config: { ...config, rev: 9 }, seededTasks: 1, existingPresets: [] }));
  await old;
  assert.equal(assistantConfigStore.get().config?.connectors?.[0]?.id, "new");
});

test("left symmetric tab grid faces right profile and four controls, never a second tab strip", () => {
  const header = stage.slice(stage.indexOf("<header"), stage.indexOf("</header>"));
  assert.match(header, /v3-asst-topbar-left[\s\S]*v3-asst-switcher[\s\S]*<\/nav>[\s\S]*v3-asst-topbar-right[\s\S]*assistant-profile-toggle/);
  assert.doesNotMatch(header, /space-pill|role="tab|radio-hud-readout|v3-asst-topbar-sep/);
  assert.equal(header.match(/<PocketIconButton\b/g)?.length, 4);
  assert.match(header, /<Phone\b[\s\S]*<CalendarClock\b[\s\S]*<PanelRight\b[\s\S]*v3-asst-tool-divider[\s\S]*<SlidersHorizontal\b[\s\S]*<MoreHorizontal\b/);
  assert.match(css, /\.v3-asst-topbar\.is-quiet\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center/);
  assert.match(css, /\.v3-asst-topbar-right\s*\{[^}]*justify-content:\s*flex-end/);
  for (const n of [3, 4]) {
    const mod = n === 4 ? ".has-4-tabs" : "";
    const rule = css.split(".v3-asst-switcher" + mod + " {")[1]?.split("}")[0] ?? "";
    assert.ok(rule.includes("grid-template-columns: repeat(" + n + ", minmax(0, 1fr))"));
    // Equal 28px controls, four-pixel spacing and 3px insets inside a 1px border.
    assert.equal(Number(rule.match(/width:\s*(\d+)px/)?.[1]), n * 28 + (n - 1) * 4 + 2 * (3 + 1));
  }
  assert.match(css, /\.v3-asst-topbar-right\s+\.pk-icon-btn\s*\{[^}]*width:\s*28px;[^}]*height:\s*28px/);
  assert.doesNotMatch(stage + inline, /\/v1\/|Demo MacBook|demo-host|not found/i);
  assert.match(stage, /<AssistantView\s+fullStage/);
  assert.match(stage, /<AiBrowserFloatingPiP scopeAgentKeys=\{\[ASSISTANT_CU_AGENT_KEY\]\} strictScopeOnly \/>/);
});

test("seed 0x0332cafe: 1000 live calendar, connector, drawer, toggle and PiP transitions", async () => {
  let seed = 0x0332cafe;
  const random = (n: number) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n; };
  let space: AssistantSpaceId = "chat";
  let profileOpen = true, pip = false, connected = false;
  const open = new Set<string>();
  const spaces = ["chat", "memories", "config", "connectors", "onboarding", "automation"] as const;
  const seen = new Set<string>();
  const config = mockApi.configView();
  createTaskCard({ title: "每日全盘复盘与记忆整理", source: "manual" });
  for (let round = 0; round < 1000; round++) {
    const index = random(presets.length);
    const preset = presets[index]!;
    const marker = `preset:${preset}`;
    const op = random(10);
    if (op < 3) {
      const created = !open.has(marker);
      const result = await applyAssistantOnboarding({ presets: [preset, preset] });
      assert.equal(result.seededTasks, Number(created));
      open.add(marker);
    } else if (op === 3 || op === 4) {
      const task = active().find(t => t.sourceRef === marker);
      if (task) {
        if (op === 3) deleteTaskCard(task.id);
        else updateTaskCard(task.id, { status: "done" });
        open.delete(marker);
      }
    } else if (op === 5) pip = !pip;
    else if (op === 6) profileOpen = !profileOpen;
    else if (op === 7) connected = !connected;
    else {
      const target = spaces[random(spaces.length)]!;
      const expected = target === space ? "chat" : target;
      space = workspace.toggleAssistantSpace(space, target);
      assert.equal(space, expected);
    }
    seen.add(space);
    assert.deepEqual(active().map(t => t.sourceRef).sort(), [...open].sort(), `round ${round}`);
    const layout = workspace.assistantWorkspaceLayout(space, profileOpen, pip);
    assert.equal(layout.drawer, space === "chat" ? null : space);
    assert.equal(layout.showCard, space === "chat" && profileOpen && !pip);
    assert.equal(workspace.toggleAssistantSpace(space, "chat"), "chat");
    if (round % 10 === 0) {
      const hosts = random(9);
      const devices = Array.from({ length: hosts + 1 }, (_, i) => ({
        id: `device-${i}`, kind: i === hosts ? "viewer" : "host", name: `machine-${round}-${i}`,
        createdAt: 0, lastSeenAt: 0, online: Boolean(random(2)),
      } as const));
      liveStore.set({ devices: Object.fromEntries(devices.map(d => [d.id, d])) });
      assistantConfigStore.set({ config: { ...config, connectors: [{ id: "feed", kind: "rss", label: "My feed", enabled: connected }] } });
      assistantStore.set({ memorySummary: { ...mockApi.assistantState().memorySummary!, totalNodes: round } });
      const card = renderToStaticMarkup(createElement(ToastProvider, null, createElement(workspace.AssistantDotCompanionCard, {
        onSelectSpace: noop, onOpenBrowserHub: noop, onClose: noop, onCall: noop,
      })));
      assert.deepEqual(card.match(/machine-\d+-\d+/g)?.filter((v,i,a) => a.indexOf(v) === i).sort() ?? [], devices.slice(0, hosts).map(d => d.name).sort());
      assert.ok(card.includes('data-testid="dot-browser-row"'));
      assert.ok(card.includes('data-testid="dot-plugins-row"'));
      assert.doesNotMatch(card, /\/v1\/|not found|demo-host|Demo MacBook/i);
      const automation = renderToStaticMarkup(createElement(ToastProvider, null, createElement(workspace.AssistantAutomationSpace)));
      assert.equal(automation.match(/已启用/g)?.length ?? 0, open.size);
      assert.equal(automation.match(/一键启用/g)?.length ?? 0, presets.length - open.size);
    }
  }
  assert.deepEqual([...seen].sort(), [...spaces].sort());
  assert.ok(taskBoardStore.get().tasks.some(t => t.source === "manual"));
});

test("no floating reopen control, duplicate full-stage controls, or overlapping profile/drawer hit areas", () => {
  assert.doesNotMatch(stage + inline + css, /v3-dot-reopen-pill|dot-companion-reopen/);
  assert.match(stage, /aria-controls="assistant-profile"/);
  assert.match(css, /\.assistant-pane-root\.is-full-stage\s*>\s*:(?:is|where)\(\.asst-dot-top-bar,\s*\.asst-welcome-top-bar\)\s*\{\s*display:\s*none/);
  const header = css.match(/\.v3-asst-topbar\.is-quiet\s*\{([^}]+)\}/)?.[1] ?? "";
  const panes = css.match(/\.v3-asst-body\s*>\s*:is\(\.v3-dot-card,\s*\.v3-dot-drawer\)\s*\{([^}]+)\}/)?.[1] ?? "";
  const height = Number(header.match(/height:\s*(\d+)px/)?.[1]);
  const inset = Number(panes.match(/margin-top:\s*(\d+)px/)?.[1]);
  assert.ok(height >= 44 && inset >= 8 && height + inset >= 52);
  assert.match(panes, /position:\s*relative/);
  assert.doesNotMatch(panes, /(?:absolute|fixed|top:\s*-|margin-left:\s*-)/);
  assert.match(css, /\.v3-asst-body\.is-centered\s*\{[^}]*display:\s*flex/);
  assert.match(css, /\.v3-asst-body\.is-exclusive\s*>\s*\.v3-asst-center\s*\{\s*display:\s*none/);
  assert.match(css, /\.aib-pip\s*~\s*\.v3-dot-card\s*\{\s*display:\s*none/);
  assert.ok(stage.indexOf("</header>") < stage.indexOf('className={`v3-asst-body'));
  for (let width = 320; width <= 2320; width += 2) {
    const fit = workspace.assistantStageFit(width);
    // If both columns are visible, keep the entire interactive chat column available.
    if (!fit.profileExclusive) assert.ok(width - 292 >= 440);
    if (!fit.drawerExclusive) assert.ok(width - 516 >= 440);
    assert.ok(!fit.profileExclusive || fit.drawerExclusive);
  }
});

test("assistant copy and comments have no reference brands or implementation routes", () => {
  const assistant = readFileSync(new URL("../src/lib/assistant.ts", import.meta.url), "utf8");
  const references = /Orca|Ibuki|伊吹|小吹|Codex\s*Dot|Dot\s*风格|T3Code|ChatGPT|参考[^\n]*(?:协议|风格|机制)|借鉴/i;
  assert.doesNotMatch(stage + inline + css + assistant, references);
  assert.doesNotMatch(stage + inline + css, /\/v1\//);
  for (const message of ["not found", "POST /v1/assistant/config failed", "HTTP 404"]) {
    assert.doesNotMatch(assistantActionError(new Error(message), "无法更新"), /not found|\/v1\/|404/i);
  }
});

test("opening an avatar chooser reserves space, and drawer autofocus cannot consume Escape in a tooltip", () => {
  assert.match(css, /\.v3-dot-card-head \.asst-avatar-reel-pop\.is-companion-picker\s*\{[^}]*position:\s*relative/);
  assert.match(css, /\.v3-dot-card-head \.asst-companion-card-ring\s*\{[^}]*aspect-ratio:\s*1/);
  const dismiss = stage.match(/<PocketIconButton[^>]*ref=\{closeButton\}[^>]*>/)?.[0] ?? "";
  assert.match(dismiss, /aria-label="关闭面板"/);
  assert.doesNotMatch(dismiss, /tooltip=/);
});

test("device checks share in-flight and completed reads across profile toggles, re-probe on reconnect or explicit refresh", async () => {
  const calls = new Map<string, number>();
  const checks = workspace.createDeviceChecks(async id => {
    calls.set(id, (calls.get(id) || 0) + 1);
    return { desktop: "未知", browser: "未开启" };
  });
  const hosts = ["local", "remote", "other"];
  const tasks = Array.from({ length: 512 }, () => Promise.all(hosts.map(id => checks.read(id))));
  await Promise.all(tasks);
  await Promise.all(hosts.map(id => checks.read(id)));
  assert.deepEqual([...calls.values()], [1, 1, 1]);
  checks.retain(new Set(["local", "remote"]));
  await Promise.all(hosts.map(id => checks.read(id)));
  assert.deepEqual([...calls.values()], [1, 1, 2]);
  checks.invalidate("local");
  await checks.read("local");
  assert.deepEqual([...calls.values()], [2, 1, 2]);
  checks.retain(new Set());
  await Promise.all(hosts.map(id => checks.read(id)));
  assert.deepEqual([...calls.values()], [3, 2, 3]);
});
