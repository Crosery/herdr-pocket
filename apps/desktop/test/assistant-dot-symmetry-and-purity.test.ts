import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as watchdog from "../../../scripts/verify/brand-hygiene-watchdog.mjs";

const source = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
const css = source("styles/app.css");
const stage = source("components/PureAssistantStage.tsx");
const inline = source("components/AssistantInlineWorkspace.tsx");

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

// Use code points so the fixtures themselves contain no product copy.
const forbidden = [
  [79, 114, 99, 97], [73, 98, 117, 107, 105], [84, 51, 32, 67, 111, 100, 101],
  [67, 111, 100, 101, 120, 32, 68, 111, 116], [77, 117, 115, 101], [0x963f, 0x58a8],
  [0x4f0a, 0x5439], [0x5c0f, 0x5439], [0x8c46, 0x5305], [67, 104, 97, 116, 71, 80, 84],
].map(points => String.fromCodePoint(...points));

test("watchdog scans comments and labels, even after a URL or a legacy-name check", () => {
  const scan = (text: string, file = "apps/desktop/src/example.tsx") => watchdog.scanBrandText(file, text);
  for (const word of forbidden) {
    for (const fragment of [`// ${word}`, `/*\n * ${word.toUpperCase()}\n */`, `<span>操作${word}完成</span>`,
      `const url = 'https://example.invalid/'; // ${word}`, `const label = '${word}';`]) {
      assert.ok(scan(fragment).length > 0);
    }
    assert.equal(scan(`/*\n * ${word}\n */`, "apps/mobile/src/styles.css")[0]?.line, 2);
    assert.ok(scan(`if (name !== "${word}") show("${word}")`, "apps/desktop/src/lib/assistantAvatarStore.ts").length > 0);
  }
  assert.deepEqual(scan("const mirrorCandidates = [portalCursorCache, interiorCandidates]; // read-only"), []);
  assert.ok(scan('const label = `接入 /v1/assistant/anything`;').length > 0);
  assert.deepEqual(scan('fetch("/v1/assistant/state")', 'apps/desktop/src/lib/client.ts'), []);
  for (const term of ["\u8fde\u63a5\u5668", "\u5b9a\u65f6\u4e0e\u8fde\u63a5", "\u5de5\u5177\u7bb1", "\u914d\u7f6e"]) {
    for (const target of ["desktop", "mobile"]) {
      assert.equal(scan(`<span>${term}</span>`, `apps/${target}/src/page.tsx`)[0]?.ruleId, "retired_client_copy");
    }
  }
});

test("the full source tree passes the same watchdog as the release gate", () => {
  const result = watchdog.scanBrandHygiene();
  assert.ok(result.scannedFiles > 0);
  assert.deepEqual(result.findings, []);
});

test("one quiet header separates the left icon switcher from the five right tools", async () => {
  const { AssistantHeader } = await import("../src/components/PureAssistantStage.tsx");
  const { ToastProvider } = await import("../src/components/PocketUI.tsx");
  const noop = () => {};
  for (const [drawer, active] of [[null, "对话"], ["memories", "备忘录"], ["automation", "能力"],
    ["plugins", "能力"], ["tools", "能力"], ["config", null], ["abilities", "能力"], ["onboarding", null]] as const) {
    const html = renderToStaticMarkup(createElement(ToastProvider, null, createElement(AssistantHeader, {
      working: 17, blocked: 2, drawer, showCard: false, toggleCard: noop, selectSpace: noop,
      openSources: noop, openTasks: noop, onCall: noop, onClear: noop,
    })));
    const left = html.indexOf('class="v3-asst-topbar-left"');
    const right = html.indexOf('class="v3-asst-topbar-right"');
    const switcher = html.indexOf('class="v3-asst-switcher"');
    const navEnd = html.indexOf("</nav>", switcher);
    assert.ok(left >= 0 && left < switcher && switcher < navEnd && navEnd < right && right < html.indexOf('aria-controls="assistant-profile"'));
    assert.doesNotMatch(html, /v3-asst-topbar-sep|radio-hud-readout/);
    const navButtons = [...html.slice(switcher, navEnd).matchAll(/<button\b([^>]*)>/g)];
    const labels = navButtons.map((m) => m[1]!.match(/aria-label="([^"]+)"/)?.[1] ?? "");
    assert.deepEqual(labels, ["对话", "备忘录", "能力"]);
    const pressedLabels = navButtons.filter((m) => m[1]!.includes('aria-pressed="true"')).map((m) => m[1]!.match(/aria-label="([^"]+)"/)?.[1] ?? "");
    assert.deepEqual(pressedLabels, active ? [active] : []);
    assert.equal(html.slice(right).match(/<button\b/g)?.length, 5);
  }
  assert.match(css, /\.v3-asst-topbar\.is-quiet\s*\{[^}]*display:\s*flex/);
  assert.match(css, /\.v3-asst-topbar-right\s*\{[^}]*justify-content:\s*flex-end/);
  assert.match(css, /\.v3-asst-topbar-right\s+\.pk-icon-btn\s*\{[^}]*flex:\s*none/);
  assert.doesNotMatch(stage + inline, /(?:not found|\/v1\/|demo-host)/i);
});

test("typing reuses the message list and a streaming append reuses unchanged bubbles", () => {
  const view = source("views/AssistantView.tsx");
  assert.match(view, /memo\(function AssistantMessages\(/);
  assert.match(view, /memo\(function AssistantBubble\(/);
  assert.match(view, /onSaveTask=\{saveTask\}/);
  assert.doesNotMatch(view, /onSaveTask=\{\(title, notes\) =>/);
});

test("the recovery modal owns sleeping sessions and sidebar buttons reset native chrome", () => {
  const sidebar = source("shell/ShellSidebar.tsx");
  assert.equal(/sidebar-sleeping-sessions|wakingSleepKey|sleepingSessions|handleWakeSleepingSession|restoreCacheStore|restore\.resume/.test(sidebar), false);
  assert.match(source("shell/ShellWork.tsx"), /openRecoveryModal\(\)/);
  const reset = source("styles/shell.css").match(/button\.v3-row\s*\{([^}]+)\}/)?.[1] ?? "";
  for (const rule of [/appearance:\s*none/, /border:\s*0\s*;/, /background:\s*transparent/]) assert.match(reset, rule);
  const modal = source("components/SessionRecoveryModal.tsx");
  assert.match(modal, /spaces\?\.\[host\.id\]/);
  assert.match(modal, /autoWakeSleepingOnOpen/);
  assert.doesNotMatch(modal, /\|\| item\.sessionKey/);
});

test("recovery labels resolve only the current computer's names without changing the resume target", async () => {
  const { recoveryDisplayItem } = await import("../src/lib/recoveryFilter.ts");
  const spaceId = "sp1bba055f0abc";
  const item = Object.freeze({ id: "lost", source: "tracked_lost", reason: "crash_lost", harness: "shell",
    lastSeenAt: 1, canResume: true, title: `修复 ${spaceId}`, where: `${spaceId} / 终端`, spaceId });
  for (const [name, expected] of [[" 设计 ", "设计"], ["研发", "研发"], [spaceId, "原空间"], ["", "原空间"]]) {
    const result = recoveryDisplayItem(item, new Map([[spaceId, name!]]));
    assert.equal(result.where, `${expected} / 终端`);
    assert.equal(result.title, `修复 ${expected}`);
    assert.equal(result.spaceId, spaceId);
    assert.equal(result.id, item.id);
  }
  assert.equal(recoveryDisplayItem({ ...item, where: undefined }, new Map()).where, "原空间");
  assert.equal(recoveryDisplayItem({ ...item, where: "终端" }, new Map([[spaceId, "设计"]])).where, "设计 · 终端");
  assert.equal(recoveryDisplayItem({ ...item, where: "设计 / 终端" }, new Map([[spaceId, "设计"]])).where, "设计 / 终端");
  assert.equal(recoveryDisplayItem({ ...item, spaceId: undefined }, new Map()).where, "原空间 / 终端");
  const historic = "sp4tt6v8y912";
  const alias = { ...item, spaceId: historic, title: `打开${historic}`, where: `${historic} / 任务`, preview: "spreadsheet" };
  const named = recoveryDisplayItem(alias, new Map([[historic, "花园"]]));
  assert.equal(named.where, "花园 / 任务");
  assert.equal(named.title, "打开花园");
  assert.equal(named.preview, "spreadsheet");
  assert.equal(recoveryDisplayItem(alias, new Map()).where, "原空间 / 任务");
  assert.equal(item.where, `${spaceId} / 终端`);
});

const restoreSettings = () => import("../../mobile/src/lib/restoreSettings.ts");

test("both settings surfaces use the same host policy and accessible controls", () => {
  const desktop = source("views/settings/FramePanes.tsx");
  const mobile = readFileSync(new URL("../../mobile/src/app/(tabs)/settings.tsx", import.meta.url), "utf8");
  for (const code of [desktop, mobile]) {
    assert.match(code, /createRestoreSettings/);
    assert.match(code, /autoContinueOnRestart/);
    assert.match(code, /autoResumeMode/);
    assert.doesNotMatch(code, /<select\b|<input\b[^>]+type=["']checkbox/);
  }
  assert.match(desktop, /<PocketSwitch/);
  assert.match(desktop, /<PocketSelect/);
  assert.match(mobile, /<PocketSheet/);
  assert.match(mobile, /<Toggle/);
  assert.match(mobile, /picker\?\.client === client/);
  assert.doesNotMatch(mobile, /useEffect\(\(\) => \{\s*setSheet\(null\)/);
});

test("restart defaults, independent host writes and locked fields, 2048 deterministic transitions", async () => {
  const { createRestoreSettings, createDemoRestoreSettings, restoreCopy } = await restoreSettings();
  assert.equal(restoreCopy.resume, "重启后自动恢复运行中会话");
  assert.equal(restoreCopy.continue, "恢复后自动继续中断的任务");
  const demo = createDemoRestoreSettings();
  const client = createRestoreSettings("first", async (...args) => demo(...args));
  const other = createRestoreSettings("second", async (...args) => demo(...args));
  await client.load();
  await other.load();
  const initial = { autoResume: true, autoResumeMode: "working_first", autoContinueOnRestart: true };
  assert.deepEqual(client.snapshot().settings, initial);
  let seed = 0x331c;
  for (let n = 0; n < 2048; n++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const policy = { ...initial, autoResume: !!(seed & 1), autoResumeMode: seed & 2 ? "working_only" : "working_first",
      autoContinueOnRestart: !!(seed & 4), autoResumeLocked: !!(seed & 8), autoResumeModeLocked: !!(seed & 16), autoContinueLocked: !!(seed & 32) };
    const writes: unknown[] = [];
    const session = createRestoreSettings("first", async (host, method, params) => {
      assert.equal(host, "first");
      if (method === "restore.settings.set") writes.push(params);
      return { ...policy, ...params };
    });
    await session.load();
    const field = (['autoResume', 'autoResumeMode', 'autoContinueOnRestart'] as const)[(seed >>> 8) % 3]!;
    const value = field === 'autoResumeMode' ? (policy.autoResumeMode === 'working_first' ? 'working_only' : 'working_first') : !policy[field];
    const blocked = field === 'autoResume' ? policy.autoResumeLocked : !policy.autoResume ||
      (field === 'autoResumeMode' ? policy.autoResumeModeLocked : policy.autoContinueLocked);
    await session.save({ [field]: value });
    assert.deepEqual(writes, blocked ? [] : [{ [field]: value }]);
    assert.deepEqual(session.snapshot().settings, blocked ? policy : { ...policy, [field]: value });
  }
  await client.save({ autoResumeMode: "working_only" });
  await client.save({ autoContinueOnRestart: false });
  await client.load();
  await other.load();
  assert.deepEqual(client.snapshot().settings, { ...initial, autoResumeMode: "working_only", autoContinueOnRestart: false });
  assert.deepEqual(other.snapshot().settings, initial);
});

test("unsupported computers are read-only, network failures do not masquerade as old versions", async () => {
  const { createRestoreSettings } = await restoreSettings();
  for (const code of ["unsupported", "offline", "timeout", "forbidden"]) {
    const methods: string[] = [];
    const session = createRestoreSettings("pc", async (_, method) => {
      methods.push(method);
      if (method === "restore.list") return { autoResume: false };
      throw Object.assign(new Error("request failed"), { code });
    });
    await session.load();
    await session.save({ autoResume: true });
    const legacy = code === "unsupported";
    assert.equal(session.snapshot().legacy, legacy);
    assert.equal(session.snapshot().settings?.autoResume, legacy ? false : undefined);
    assert.equal(Boolean(session.snapshot().error), !legacy);
    assert.deepEqual(methods, legacy ? ["restore.settings.get", "restore.list"] : ["restore.settings.get"]);
  }
});

test("only acknowledged writes change the view, pending requests cannot affect another host", async () => {
  const { createRestoreSettings } = await restoreSettings();
  let resolve: (result: unknown) => void = () => {};
  const held = new Promise((done) => { resolve = done; });
  const initial = { autoResume: true, autoResumeMode: "working_only", autoContinueOnRestart: true };
  const writes: string[] = [];
  const first = createRestoreSettings("one", async (host, method) => {
    if (method === "restore.settings.get") return initial;
    writes.push(host);
    return held;
  });
  const second = createRestoreSettings("two", async () => initial);
  await first.load();
  const save = first.save({ autoResume: false });
  const repeats = Array.from({ length: 1000 }, () => first.save({ autoResume: false }));
  // Check before awaiting: a missing lock would otherwise wait forever for the held reply.
  assert.equal(writes.length, 1);
  await Promise.all(repeats);
  assert.deepEqual(writes, ["one"]);
  assert.equal(first.snapshot().busy, true);
  assert.deepEqual(first.snapshot().settings, initial);
  await second.load();
  resolve({ ...initial, autoResume: false });
  await save;
  assert.equal(first.snapshot().settings?.autoResume, false);
  assert.equal(second.snapshot().settings?.autoResume, true);
  const bad = createRestoreSettings("one", async (_, method) => method === "restore.settings.get" ? initial : {});
  await bad.load();
  await bad.save({ autoResume: false });
  assert.deepEqual(bad.snapshot().settings, initial);
  assert.ok(bad.snapshot().error);
  assert.equal(bad.snapshot().busy, false);
});

test("the stage has one live portrait and a labelled profile trigger, including empty conversations", async () => {
  const { AssistantAvatarChooser } = await import("../src/components/AssistantAvatarChooser.tsx");
  for (const expanded of [false, true]) {
    const html = renderToStaticMarkup(createElement(AssistantAvatarChooser, {
      variant: "stage", assistantName: "小羊", mood: "thinking", busy: true,
      onToggleProfile: () => {}, profileOpen: expanded,
    }));
    assert.ok(html.includes(`aria-expanded="${expanded}"`));
    assert.match(html, /aria-controls="assistant-profile"/);
    assert.match(html, /data-mood="thinking"/);
    assert.match(html, /class="asst-stage-caption"/);
    assert.equal(html.match(/<button\b/g)?.length, 1);
    assert.doesNotMatch(html, /aria-haspopup="listbox"/);
  }
  assert.match(source("styles/assistant-call.css"), /\.asst-avatar-stage\.is-stage \.asst-bighead-frame\s*\{[^}]*width:\s*58px;[^}]*height:\s*58px;/);
  assert.match(stage, /\[profileOpen, setProfileOpen\] = useState<boolean>\(\(\) => resolveInitialDotCardOpen\(\)\)/);
  const view = source("views/AssistantView.tsx");
  assert.match(view, /variant="stage"/);
  assert.match(view, /!onToggleProfile &&/);
});

test("the three abilities and a separate preferences entry have readable names and errors", () => {
  const views = [stage, inline, source("views/AssistantView.tsx"), source("views/settings/AssistantMemoryPane.tsx"),
    source("views/settings/AssistantSettings.tsx"), source("views/settings/ModelsSection.tsx"), source("views/settings/ProvidersSection.tsx")];
  for (const code of views) {
    assert.equal(/\u8fde\u63a5\u5668|\u5b9a\u65f6\u4e0e\u8fde\u63a5|\u5de5\u5177\u7bb1|\u914d\u7f6e|外部来源|消息来源|管理工具|\/v1\//.test(code), false);
    assert.equal(/toast\(\(\w+ as Error\)\.message/.test(code), false);
  }
  for (const label of ["定时与主动提醒", "消息订阅", "连接", "办事工具"]) assert.ok((stage + inline).includes(label));
  assert.match(stage, /data-testid="assistant-inline-config-btn"/);
  assert.match(stage, /data-testid="assistant-tools-open-btn"/);
  for (const id of ["subscriptions", "social", "tools", "config", "onboarding"]) assert.ok(stage.includes(`selectSpace("${id}")`));
  assert.match(inline, /await loadAssistantConfig\(\)/);
  assert.match(source("views/settings/AssistantMemoryPane.tsx"), /assistantActionError\(.*state\.error/);
});

test("compact header folds secondary controls in a single 44px row and the model name shrinks before the task and send buttons", () => {
  const callStyles = source("styles/assistant-call.css");
  assert.match(css, /@container assistant-stage \(max-width: 480px\)\s*\{\s*\.is-centered-dot \.v3-asst-topbar-right \.v3-asst-topbar-secondary\s*\{\s*display:\s*none;/);
  assert.match(callStyles, /\.asst-driver-picker-wrap\s*\{[^}]*min-width:\s*0;/);
  assert.match(callStyles, /\.asst-quick-task-chip\s*\{[^}]*flex:\s*none;[^}]*white-space:\s*nowrap/);
  assert.match(source("styles/shell.css"), /\.v3-root:has\(\.is-assistant-mode\) ~ \.toast-viewport\s*\{[^}]*left: 14px/);
});

test("reply preferences, models and voice are directly reachable without scrolling past other forms", async () => {
  const { AssistantInlineConfigSpace } = await import("../src/components/AssistantInlineWorkspace.tsx");
  const { ToastProvider } = await import("../src/components/PocketUI.tsx");
  for (const tab of ["reply", "models", "voice", "prompts"] as const) {
    const html = renderToStaticMarkup(createElement(ToastProvider, null,
      createElement(AssistantInlineConfigSpace, { subTab: tab, onSubTab: () => {} })));
    const tabs = [...html.matchAll(/<button\b[^>]*role="tab"[^>]*>([^<]+)<\/button>/g)];
    assert.deepEqual(tabs.map(m => m[1]), ["回复方式", "模型", "名字与语音", "提示词"]);
    assert.equal(tabs.filter(m => m[0].includes('aria-selected="true"')).length, 1);
    assert.equal(html.includes('data-testid="assistant-save-engine-btn"'), tab === "reply");
    assert.equal(html.includes("选择语音模型"), tab === "voice");
  }
  assert.match(stage, /if \(!assistantStore\.get\(\)\.voice\)[^}]*openConfig\("voice"\)/);
  const providers = source("views/settings/ProvidersSection.tsx");
  assert.match(providers, /resolveEffectiveDriverAgent\(driverAgentKey, onlineAgents\)/);
  assert.doesNotMatch(providers, /免额外云端|故障顺延/);
});

test("lost save responses require a readback and malformed policies never enable writes", async () => {
  const { createRestoreSettings } = await restoreSettings();
  const defaults = { autoResume: true, autoResumeMode: "working_first", autoContinueOnRestart: true };
  let persisted = defaults;
  const client = createRestoreSettings("pc", async (_, method, params) => {
    if (method === "restore.settings.set") {
      persisted = { ...persisted, ...params };
      throw new Error("response lost");
    }
    return persisted;
  });
  await client.load();
  await client.save({ autoContinueOnRestart: false });
  assert.ok(client.snapshot().error);
  assert.deepEqual(client.snapshot().settings, defaults);
  await client.load();
  assert.equal(client.snapshot().error, "");
  assert.equal(client.snapshot().settings?.autoContinueOnRestart, false);
  for (const malformed of [null, {}, { ...defaults, autoResume: "yes" }, { ...defaults, autoResumeMode: "unknown" },
    { ...defaults, autoContinueOnRestart: 1 }, { ...defaults, autoContinueLocked: 0 }]) {
    const methods: string[] = [];
    const bad = createRestoreSettings("pc", async (_, method) => { methods.push(method); return malformed; });
    await bad.load();
    await bad.save({ autoResume: false });
    assert.deepEqual(methods, ["restore.settings.get"]);
    assert.equal(bad.snapshot().settings, null);
    assert.ok(bad.snapshot().error);
  }
});
