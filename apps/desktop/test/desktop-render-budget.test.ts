import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(css|svg|webp|png|jpg)$/.test(url)) return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      fileName: url,
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { RichMarkdown, clearMarkdownParseCacheForTest, getMarkdownParseCacheStatsForTest: stats, trimMarkdownParseCache } =
  await import("../src/lib/markdown.tsx");
const { ChatTimelineRows } = await import("../src/components/ChatTimeline.tsx");
const { applyMemoryPressureCacheTrim } = await import("../src/lib/memoryPressureCleanup.ts");
const render = (text: string) => renderToStaticMarkup(createElement(RichMarkdown, { text }));

test("long Markdown entries evict by total weight before the 512-entry ceiling, refresh recency and release all charges", () => {
  clearMarkdownParseCacheForTest();
  const long = "An example paragraph with repeated text. ".repeat(2400);
  const first = render(`first ${long}`);
  const hot = render("**frequent** item");
  for (let i = 0; i < 96; i++) {
    render(`${i} ${long}`);
    assert.equal(render("**frequent** item"), hot);
  }
  assert.ok(stats().size < 98, "a count-only cache retains all large messages");
  assert.ok(stats().bytes > 0 && stats().bytes <= 16 * 1024 ** 2);
  assert.equal(stats().hits, 96);
  const previous = stats();
  assert.equal(render(`first ${long}`), first);
  assert.equal(stats().misses, previous.misses + 1);
  assert.equal(render("**frequent** item"), hot);
  const before = stats();
  assert.equal(trimMarkdownParseCache(1), before.size - 1);
  const after = stats();
  assert.ok(after.bytes > 0 && after.bytes < before.bytes);
  assert.equal(render("**frequent** item"), hot);
  assert.equal(stats().bytes, after.bytes);
  applyMemoryPressureCacheTrim("hard");
  assert.equal(stats().size, 0);
  assert.equal(stats().bytes, 0);
});

test("Markdown accounts for dense AST nodes, attributes, fenced code and footnotes, even at equal text length", () => {
  const weight = (text: string) => {
    clearMarkdownParseCacheForTest();
    render(text);
    return stats().bytes;
  };
  const dense = "**value** [link](https://example.com) ".repeat(640);
  assert.ok(weight(dense) > weight("x".repeat(dense.length)) * 2);
  for (const text of ["```\n" + "t".repeat(2048) + "\n```", "note[^1]\n\n[^1]: " + "f".repeat(2048)]) {
    assert.ok(weight(text) >= 2 * (text.length + 2048));
  }
  clearMarkdownParseCacheForTest();
  assert.equal(stats().bytes, 0);
});

test("hidden timeline appends stay warm while visibility, scope changes, trims and replacements always refresh", () => {
  // Exercise React.memo's actual equality function on the component exported to AgentsView.
  const same = ChatTimelineRows.compare;
  assert.equal(typeof same, "function");
  const rows = ["first", "tail"].map(id => ({ id, kind: "assistant", text: id, ts: 1 }));
  const hidden = { agentKey: "a", sessionScopeKey: "a:session", isVisible: false, rows, subs: [], freshLiveIds: new Set() };
  const visible = { ...hidden, isVisible: true };
  for (let i = 0; i < 4096; i++) {
    const next = { ...hidden, rows: [...rows, { ...rows[1], id: `next-${i}` }] };
    assert.equal(same(hidden, next), true);
    assert.equal(same(visible, { ...next, isVisible: true }), false);
    assert.equal(same(next, hidden), false);
  }
  assert.equal(same(visible, { ...visible }), true);
  assert.equal(same(hidden, visible), false);
  assert.equal(same(visible, hidden), false);
  for (const update of [
    { sessionScopeKey: "a:replacement" }, { agentKey: "b" }, { deviceId: "elsewhere" }, { rows: [] },
    { rows: [rows[1]] }, { rows: [rows[1], rows[0]] }, { rows: [rows[0], { ...rows[1], id: "new" }] },
    { rows: [{ ...rows[0], id: "prefix" }, ...rows] }, { activeQuestionCallId: "question" },
  ]) assert.equal(same(hidden, { ...hidden, ...update }), false);
  assert.equal(same(visible, { ...visible, onOpenFile() {} }), false);
});

const detail = await import("../src/components/ProcessDetailModal.tsx");

test("the process detail index borrows the live array and never pins detached transcripts or media", () => {
  // Deterministically simulate collection. A WeakRef to a newly sliced array
  // would disappear even while the actual conversation is still on screen.
  const native = globalThis.WeakRef;
  const sources: unknown[] = [];
  let collected = false;
  const prefix = Array.from({ length: 128 }, (_, i) => ({ id: `item-${i}`, kind: "assistant_message", text: "example" }));
  const events = [...prefix,
    { kind: "tool_call", name: "bash", call_id: "call", input: { command: "build-sample" } },
    { kind: "tool_result", call_id: "call", output: "x".repeat(15_000) + " final line" },
  ];
  try {
    globalThis.WeakRef = class {
      constructor(source: unknown) { sources.push(source); }
      deref() { return collected ? undefined : sources[0]; }
    } as typeof WeakRef;
    detail.publishAgentRecentEventsForProcessDetail("example", events, "session");
    assert.equal(sources.length, 1);
    assert.equal(sources[0], events);
    const tail = detail.recentProcessEvents("example", "session");
    assert.equal(tail.length, 120);
    assert.equal(tail[0], events.at(-120));
    const proc = { pid: 1, name: "build-sample", command: "build-sample" };
    const matched = detail.correlateClientCommandOutput(proc, tail);
    assert.equal(matched?.outputTruncated, true);
    assert.ok(matched?.output.endsWith(" final line"));
    assert.deepEqual(detail.recentProcessEvents("example", "replacement"), []);
    collected = true;
    assert.deepEqual(detail.recentProcessEvents("example", "session"), []);
  } finally {
    globalThis.WeakRef = native;
    detail.publishAgentRecentEventsForProcessDetail("example", []);
  }
});

test("process detail cannot restore a cleared session and evicts the oldest of 33 distinct agents", () => {
  const events = [{ id: "one", kind: "assistant_message", text: "sample" }];
  for (let i = 0; i < 33; i++) detail.publishAgentRecentEventsForProcessDetail(`agent-${i}`, events, "s");
  assert.deepEqual(detail.recentProcessEvents("agent-0", "s"), []);
  assert.deepEqual(detail.recentProcessEvents("agent-32", "s"), events);
  detail.publishAgentRecentEventsForProcessDetail("agent-32", [], "s");
  assert.deepEqual(detail.recentProcessEvents("agent-32", "s"), []);
});

const layout = await import("../src/lib/chatLayoutTelemetry.ts");

test("hard pressure can trim only a pinned, measured transcript with a valid page boundary above the viewport", () => {
  const events = Array.from({ length: 200 }, (_, i) => ({ pos: String(1 + Math.floor(i / 2)) }));
  // One folded row consumes multiple positions. The bottom of a tall pane can
  // still show more than 80 source events, which must survive the smaller cap.
  const children = Array.from({ length: 50 }, (_, i) => ({
    dataset: { chatPos: String(2 * i + 1) },
    getBoundingClientRect: () => ({ top: (i - 25) * 32 }),
  }));
  const column = { children };
  const pane = { scrollHeight: 1600, clientHeight: 800, scrollTop: 800, getBoundingClientRect: () => ({ top: 0 }) };
  const position = layout.pressureTailPosition(pane, column, events);
  assert.equal(position, "45");
  assert.equal(layout.foregroundTailKeep(events, 80, position), 112);
  for (const scrollTop of [0, 500, 720, 780, 890]) {
    assert.equal(layout.pressureTailPosition({ ...pane, scrollTop }, column, events), undefined);
  }
  assert.equal(layout.pressureTailPosition({ ...pane, clientHeight: 0 }, column, events), undefined);
  assert.equal(layout.pressureTailPosition({ ...pane, scrollHeight: 800, scrollTop: 0 }, column, events), undefined);
  assert.equal(layout.pressureTailPosition(pane, { children: [] }, events), undefined);
  assert.equal(layout.pressureTailPosition(pane, column, [{ pos: "other" }]), undefined);
  assert.equal(layout.pressureTailPosition(pane, column, [{ pos: "45" }]), undefined);
});

test("hidden tail token growth can defer rendering but a rewrite, a changed handler or an untracked timeline cannot", () => {
  const row = { id: "tail", kind: "assistant", text: "starting", ts: 1, partial: true };
  const before = { isVisible: false, sessionScopeKey: "a:session", rows: [row], freshLiveIds: new Set() };
  const compare = ChatTimelineRows.compare;
  const append = { ...before, rows: [row, { ...row, id: "next" }] };
  assert.equal(compare(before, { ...append, onOpenFile() {} }), false);
  assert.equal(compare(before, { ...append, freshLiveIds: undefined }), false);
  assert.equal(compare(before, { ...before, rows: [{ ...row, text: "rewritten" }] }), false);
  assert.equal(compare(before, { ...before, rows: [{ ...row, text: "start" }] }), false);
  assert.equal(compare(before, { ...before, rows: [{ ...row, text: "starting with the next token" }] }), true);
  assert.equal(compare(before, { ...before, rows: [{ ...row, text: "starting with the next token" }], isVisible: true }), false);
});
