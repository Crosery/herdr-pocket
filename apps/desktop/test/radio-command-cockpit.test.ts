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

test("the main account key never lights up for an open project assistant or an unverified account", t => {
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
  const key = () => button("dot-connectors-btn");
  assert.match(key(), /主助理连接 · 1 个 · 0 个在线/);
  assert.doesNotMatch(key(), /aria-current|data-state="online"/);
  assert.match(key(), /data-state="bound"/);
  assistantPhoneStore.set({ activeAssistantId: "main", accounts: [account("main", b!.id, "connected")] });
  assert.match(key(), /aria-current="page"/);
  assert.match(key(), /data-state="online"/);
  const feed = () => button("dot-subscriptions-btn");
  assert.doesNotMatch(feed(), /aria-current/);
  launchPhoneSection("subscriptions");
  assert.equal(phoneNavigationStore.get().route, "sources");
  assert.equal(phoneNavigationStore.get().sourceFocus, "subscriptions");
  assert.match(feed(), /aria-current="page"/);
  assert.doesNotMatch(key(), /aria-current/);
  assert.doesNotMatch(button("dot-quick-memories"), /aria-current/);
  openPhone("sources");
  assert.doesNotMatch(key() + feed(), /aria-current/);
  launchPhoneSection("accounts");
  assert.match(key(), /aria-current="page"/);
  assistantPhoneStore.set({ open: false });
  assert.doesNotMatch(key(), /aria-current/);
});

test("shared partners show real peers and unread only while unlocked; disabling removes the entire key", t => {
  const assistant = assistantStore.get(), tea = teaHouseStore.get(), phone = assistantPhoneStore.get(), nav = phoneNavigationStore.get();
  t.after(() => {
    assistantStore.set(assistant); teaHouseStore.set(tea); assistantPhoneStore.set(phone); phoneNavigationStore.set(nav);
  });
  const metadata = { signPublicKey: "", dhPublicKey: "", fingerprint: "", createdAt: 0, updatedAt: 0 };
  const identity = { ...metadata, accountId: "owner", identityId: "self", displayName: "自己" };
  assistantStore.set({ settings: { ...assistant.settings, teaHouseEnabled: true } });
  assistantPhoneStore.set({ activeAssistantId: "project", open: true });
  phoneNavigationStore.set({ route: "partners" });
  teaHouseStore.set({
    ready: true, identity, vaultLocked: false, unreadByRoom: { direct: 1, group: 2 },
    peers: [identity.identityId, "friend"].map(peerIdentityId => ({
      ...metadata, peerIdentityId, pinned: false, status: "", displayName: peerIdentityId,
    })),
  });
  const key = () => button("dot-teahouse-row");
  assert.match(key(), /aria-current="page"/);
  assert.equal(key().match(/<img\b/g)?.length, 1, "The owner's own portrait must not be repeated as a peer");
  assert.match(key(), /3 条未读/);
  teaHouseStore.set({ vaultLocked: true });
  assert.match(key(), /已锁定/);
  assert.doesNotMatch(key(), /<img\b|未读|rc-unread/);
  teaHouseStore.set({ vaultLocked: false, ready: false });
  assert.doesNotMatch(key(), /<img\b|未读|rc-unread/);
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
