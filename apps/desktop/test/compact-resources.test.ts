import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { clearSessionEventsCache, getCachedSessionEvents, listCachedSessionEvents, setCachedSessionEvents, trimSessionEventsCacheForBackground } from "../src/lib/sessionEventsCache.ts";

const read = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");

test("heavy tool history evicts whole cold sessions, retains recent entries and survives replacements", () => {
  clearSessionEventsCache();
  const data = "界".repeat(512 * 1024);
  for (let i = 0; i < 48; i++) {
    const session = String(i);
    const rows = Array.from({ length: 4 }, (_, k) => ({ id: `${k}`, session, ts: i, pos: session, call_id: "tool", kind: "tool_result" as const, output: data, is_error: false }));
    setCachedSessionEvents("agent", session, rows, "older");
    if (i >= 1) getCachedSessionEvents("agent", "1");
  }
  assert.ok(listCachedSessionEvents().length <= 16);
  assert.equal(getCachedSessionEvents("agent", "0"), null);
  assert.equal(getCachedSessionEvents("agent", "1")?.events.length, 4);
  assert.equal(getCachedSessionEvents("agent", "47")?.olderCursor, "older");
  trimSessionEventsCacheForBackground();
  assert.ok(listCachedSessionEvents().length <= 4);
  clearSessionEventsCache();
  for (let i = 0; i < 2000; i++) setCachedSessionEvents("agent", String(i % 8), [{ id: "id", session: "s", ts: 0, kind: "tool_call", call_id: "k", name: "edit", input: { patch: [data] } }]);
  assert.equal(listCachedSessionEvents().length, 8);
  setCachedSessionEvents("agent", "1", [{id:"one", session:"1", ts:1, kind:"tool_call", name:"write",call_id:"x",input:{ body: Array(70).fill(data) }}]);
  assert.equal(getCachedSessionEvents("agent", "1"), null);
  assert.equal(listCachedSessionEvents().length, 7);
  clearSessionEventsCache();
});

test("narrow HUD retains both gauges, warnings are not confirmations and send stays short", () => {
  assert.doesNotMatch(read("styles/app.css"), /\.composer-hud-cache\s*\{\s*display:\s*none/);
  assert.match(read("components/QuotaAlertDock.tsx"), /severity:\s*"warn"\s*\|\s*"critical"\s*\|\s*"exhausted"/);
  assert.match(read("components/PeerMessageRow.tsx"), /<Bot\s/);
  assert.match(read("components/PeerMessageRow.tsx"), /busy \? "提交中…" : "发送"/);
});

test("resource display distinguishes memory and on-disk data with WebView breakdown", () => {
  const src = read("views/settings/Panes.tsx");
  assert.match(src, /应用内存/);
  assert.match(src, /本地数据占用/);
  assert.match(src, /WebView.*mb\(u.process.webviewBytes\)/);
});
