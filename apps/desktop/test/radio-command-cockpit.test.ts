import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AssistantPhoneAccount } from "../src/lib/assistantPhoneTypes.ts";

registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { AssistantDotCompanionCard } = await import("../src/components/AssistantInlineWorkspace.tsx");
const { radioBulletin } = await import("../src/components/RadioCommand.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { assistantStore } = await import("../src/lib/assistant.ts");
const { assistantPhoneStore, SOCIAL_PHONE_CHANNELS } = await import("../src/lib/assistantPhoneState.ts");
const { launchPhoneSection, openPhone, phoneNavigationStore } = await import("../src/lib/phoneNavigation.ts");
const { teaHouseStore } = await import("../src/lib/teaHouse.ts");

function render() {
  const noop = () => {};
  return renderToStaticMarkup(createElement(ToastProvider, null, createElement(AssistantDotCompanionCard, {
    onSelectSpace: noop, onOpenBrowserHub: noop, onCall: noop, onClose: noop,
  })));
}

function button(id: string) {
  const element = render().match(/<button\b[^>]*>[\s\S]*?<\/button>/g)?.find(b => b.includes(`data-testid="${id}"`));
  assert.ok(element, `Missing ${id}`);
  return element;
}

test("phone section launchers target sources/accounts/subscriptions and right card stays decluttered", t => {
  const original = assistantPhoneStore.get(), before = phoneNavigationStore.get();
  t.after(() => { assistantPhoneStore.set(original); phoneNavigationStore.set(before); });
  const account = (assistantId: string, channel: AssistantPhoneAccount["channel"], liveState: AssistantPhoneAccount["liveState"]) => ({
    assistantId, channel, id: assistantId + channel, enabled: true, liveState,
    channelLabel: channel, displayName: assistantId, unreadCount: 0, pendingCount: 0,
  });
  const [a, b] = SOCIAL_PHONE_CHANNELS;
  assistantPhoneStore.set({
    open: true, serverBacked: true, activeAssistantId: "project",
    accounts: [account("project", a!.id, "connected"), account("main", b!.id, "connecting")],
  });
  launchPhoneSection("accounts");
  assert.equal(phoneNavigationStore.get().route, "sources");
  assert.equal(phoneNavigationStore.get().sourceFocus, "accounts");
  launchPhoneSection("subscriptions");
  assert.equal(phoneNavigationStore.get().route, "sources");
  assert.equal(phoneNavigationStore.get().sourceFocus, "subscriptions");
  openPhone("sources");
  assert.equal(phoneNavigationStore.get().route, "sources");
  assert.equal(phoneNavigationStore.get().sourceFocus, null);
  const html = render();
  assert.ok(html.includes('data-testid="dot-browser-row"'));
  assert.ok(html.includes('data-testid="dot-plugins-row"'));
  assert.ok(html.includes('data-testid="dot-device-summary"'));
  assert.doesNotMatch(html, /dot-connectors-btn|dot-subscriptions-btn|dot-teahouse-row|dot-quick-memories/);
});

test("companion card omits partner keys regardless of teaHouseEnabled while phone partner navigation stays active", t => {
  const assistant = assistantStore.get(), tea = teaHouseStore.get(), phone = assistantPhoneStore.get(), nav = phoneNavigationStore.get();
  t.after(() => {
    assistantStore.set(assistant); teaHouseStore.set(tea); assistantPhoneStore.set(phone); phoneNavigationStore.set(nav);
  });
  assistantStore.set({ settings: { ...assistant.settings, teaHouseEnabled: true } });
  assistantPhoneStore.set({ activeAssistantId: "project", open: true });
  phoneNavigationStore.set({ route: "partners" });
  assert.doesNotMatch(render(), /dot-teahouse-row|rc-negative/);
  assistantStore.set({ settings: { ...assistant.settings, teaHouseEnabled: false } });
  assert.doesNotMatch(render(), /dot-teahouse-row|rc-negative/);
});

test("subscriptions use only linked enabled feeds, choose the latest real headline and deduplicate legacy names", () => {
  const source = (id: string, enabled = true) => ({
    id, linkedFeedId: id, name: id, kind: "rss" as const, enabled, target: "", createdAt: 0,
  });
  const feed = (id: string, publishedAt: number) => ({
    ...source(id), items: [{ id, feedId: id, title: id + "更新", publishedAt }],
  });
  const sources = { pocketInternalEnabled: true, sources: [source("研发"), source("设计"), source("已关闭", false)] };
  const feeds = [feed("设计", 2), feed("研发", 1), feed("已关闭", 3), feed("未绑定", 4)];
  const legacy = [{ id: "legacy", label: "设计", kind: "rss" as const, enabled: true }];
  const result = radioBulletin(sources, feeds, legacy);
  const enabled = ["工作动态", "研发", "设计"];
  assert.equal(result.count, enabled.length);
  assert.deepEqual(result.labels.split(" · ").sort(), enabled.sort());
  assert.equal(result.headline, "设计更新");
  assert.deepEqual(radioBulletin({ pocketInternalEnabled: false, sources: [] }, feeds), {
    count: 0, headline: "尚未订阅", labels: "尚未订阅",
  });
  const paused = feeds.map(f => f.id === "设计" ? { ...f, enabled: false } : f);
  const other = radioBulletin(sources, paused, legacy);
  assert.equal(other.headline, "研发更新");
  assert.equal(other.count, enabled.length - 1);
  assert.doesNotMatch(other.labels, /设计/);
});

test("subscription labels honor explicit delivery role, and cached items cannot cross feed boundaries", () => {
  const source = { id: "source", name: "动态", linkedFeedId: "local", kind: "rss" as const,
    enabled: true, target: "", createdAt: 0 };
  const feed = { ...source, id: source.linkedFeedId, items: [
    { id: "entry", feedId: "other", title: "不属此来源", publishedAt: 2 },
    { id: "entry", feedId: source.linkedFeedId, title: "当前消息", publishedAt: 1 },
  ] };
  const channel = { kind: "webhook" as const, enabled: true };
  const result = radioBulletin({ pocketInternalEnabled: false, sources: [source] }, [feed], [
    { ...channel, id: "disabled", role: "subscription", liveState: "paused", label: "已暂停" },
    { ...channel, id: "inbox", role: "im", label: "对话" },
    { ...channel, id: "notice", role: "subscription", label: "通知" },
  ]);
  assert.equal(result.count, 2);
  assert.deepEqual(result.labels.split(" · ").sort(), ["动态", "通知"].sort());
  assert.equal(result.headline, "当前消息");
});
