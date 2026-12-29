import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TeaDecryptedMessage } from "@herdr-pocket/protocol";
import type { AssistantPhoneAccount, AssistantPhoneMessage } from "../src/lib/assistantPhoneState.ts";
import type { UpstreamFeed } from "../src/lib/taskBoardStore.ts";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import ts from "typescript";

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
const { continuesDispatch, continuesPartner, RadioDispatch } = await import("../src/components/RadioDispatch.tsx");
const { AssistantPhoneAccountRoster } = await import("../src/components/AssistantPhoneAccountRoster.tsx");
const { journalFeed } = await import("../src/components/AssistantPhoneJournalTab.tsx");

test("dispatch headers only fold unambiguous contiguous authors", () => {
  const message: AssistantPhoneMessage = {
    id: "initial", senderKind: "external", senderName: "伙伴", text: "先看展", timeLabel: "下午",
  };
  const next = { ...message, id: "next", text: "再去中庭" };
  assert.ok(continuesDispatch(message, next, true));
  assert.equal(continuesDispatch(message, next, false), false, "same display names do not identify group authors");
  assert.equal(continuesDispatch(undefined, next, true), false);
  for (const senderKind of ["assistant", "owner_takeover"] as const) {
    const first = { ...message, senderKind };
    const current = { ...next, senderKind };
    assert.ok(continuesDispatch(first, current, false));
    assert.equal(continuesDispatch(first, next, true), false);
    assert.equal(continuesDispatch({ ...first, deliveryState: "failed" }, current, true), false);
  }
  assert.equal(continuesDispatch({ ...message, senderKind: "assistant" }, { ...next, senderKind: "owner_takeover" }, true), false);
});

test("room joins require verified, adjacent messages with the same room, day and identity", () => {
  const first: TeaDecryptedMessage = {
    roomId: "private", roomSeq: 1, msgId: "initial", senderIdentityId: "contact",
    senderDeviceId: "viewer", senderDisplayName: "伙伴", kind: "dm", keyEpoch: 1,
    text: "收到", verified: true, createdAt: new Date(0).setHours(12, 0, 0, 0),
  };
  const next = { ...first, roomSeq: first.roomSeq + 1, msgId: "next" };
  assert.ok(continuesPartner(first, next));
  const tomorrow = new Date(first.createdAt);
  tomorrow.setDate(tomorrow.getDate() + 1);
  for (const patch of [
    { senderIdentityId: "other" }, { roomId: "elsewhere" }, { verified: false },
    { decryptError: "no key" }, { createdAt: tomorrow.getTime() }, { roomSeq: next.roomSeq + 1 },
  ]) {
    assert.equal(continuesPartner(first, { ...next, ...patch }), false);
  }
  assert.equal(continuesPartner({ ...first, verified: false }, next), false);
});

test("the inline delivery stamp neither invents success nor disappears on a continuation", () => {
  for (const receipt of [undefined, "sending", "failed", "sent", "unverified"] as const) {
    const markup = renderToStaticMarkup(createElement(RadioDispatch, {
      side: "owner_takeover", name: "自己", time: "下午", continuation: true, receipt, children: "确认",
    }));
    assert.equal(markup.includes("已发送"), receipt === "sent");
    assert.equal(markup.includes("data-state="), Boolean(receipt));
    assert.equal(markup.includes("ap-msg-meta"), false);
    assert.ok(markup.includes("确认") && markup.includes("下午"));
  }
});

test("the source matrix renders every account, including the fifth, with one active choice and stable order", () => {
  const sample = ["甲", "乙", "丙", "丁", "戊"].map((name): AssistantPhoneAccount => ({
    id: name, assistantId: "main", channel: "qq", channelLabel: "消息", displayName: name,
    enabled: true, liveState: "connected", unreadCount: 0, pendingCount: 0,
  }));
  const original = structuredClone(sample);
  const render = (activeAccountId: string | null, searchQuery = "") => {
    const markup = renderToStaticMarkup(createElement(AssistantPhoneAccountRoster, {
      assistantId: "main", accounts: sample, activeAccountId, searchQuery,
      onSearchChange: () => {}, onSelectAccount: () => {},
    }));
    const buttons = [...markup.matchAll(/<button\b[^>]*>/g)].map(([tag]) => ({
      id: tag.match(/data-testid="phone-source-([^"]+)"/)?.[1],
      selected: tag.includes('aria-pressed="true"'),
      disabled: tag.includes(" disabled"),
    }));
    assert.equal(buttons.some(b => b.disabled), false);
    return {
      ids: buttons.map(b => b.id),
      selected: buttons.filter(b => b.selected).map(b => b.id),
    };
  };
  const ids = ["all", ...original.map(account => "account-" + account.id)];
  assert.deepEqual(render(null), { ids, selected: ["all"] });
  for (const account of original) {
    const key = "account-" + account.id;
    assert.deepEqual(render(account.id), { ids, selected: [key] });
    assert.deepEqual(render(account.id, account.displayName), { ids: ["all", key], selected: [key] });
  }
  assert.deepEqual(render("removed"), render(null));
  assert.deepEqual(sample, original);
});

test("journal preserves source attribution across colliding entry ids and excludes disabled caches", () => {
  const feed = (id: string, publishedAt?: number): UpstreamFeed => ({
    id, name: id, kind: "rss", target: "", enabled: true, items: [{ id: "same", feedId: id, title: id, publishedAt }],
  });
  const older = Date.now();
  const feeds = [feed("untimed"), feed("first", older), feed("later", older + 1), feed("unsubscribed"), { ...feed("paused"), enabled: false }];
  const sources = feeds.map(f => ({ id: f.id, name: f.name, enabled: f.id !== "unsubscribed", linkedFeedId: f.id }));
  const { channels, news } = journalFeed(sources, feeds);
  assert.deepEqual(news.map(n => n.source.id), ["later", "first", "untimed"]);
  assert.ok(news.every(n => n.source.linkedFeedId === n.item.feedId));
  assert.equal(channels.find(c => c.source.id === "paused")?.items.length, 0);
  assert.equal(news.at(-1)?.item.publishedAt, undefined);
});
