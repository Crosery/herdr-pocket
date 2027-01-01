import assert from "node:assert/strict";
import test from "node:test";
import { HostMetricsRequestFence, shouldPollHostMetrics } from "@herdr-pocket/viewer-core/host-metrics";
import { createSmoothStreamState, stepSmoothStream } from "@herdr-pocket/viewer-core/stream-step";
import { splitStableMarkdownPrefix } from "@herdr-pocket/viewer-core/stream-markdown";

test("after reconnect a late reply cannot replace a new sample or release its slot", () => {
  const fence = new HostMetricsRequestFence();
  const host = { id: "paired", online: true };
  const sig = host.id + ":";
  fence.reconcile([host]);
  const old = fence.begin(host.id, sig)!;
  assert.ok(fence.isCurrent(old, host));
  for (const state of [[], [{ ...host, online: false }]]) {
    fence.reconcile(state);
    fence.reconcile([host]);
    const current = fence.begin(host.id, sig)!;
    assert.ok(current);
    assert.equal(fence.finish(old), false);
    assert.equal(fence.isCurrent(old, host), false);
    assert.equal(fence.isCurrent(current, host), true);
    assert.equal(fence.begin(host.id, sig), null);
  }
  assert.equal(shouldPollHostMetrics({ visible: false, hostOnline: true, unsupported: false }), false);
});

test("every revealed prefix is valid UTF-16 and a blank line inside an open code fence is not stable", () => {
  const markdown = "~~~text\n𝒜\n\n正在写入";
  let state = createSmoothStreamState();
  for (const prefix of Array.from(markdown).keys()) {
    const target = Array.from(markdown).slice(0, prefix + 1).join("");
    const step = stepSmoothStream(state, target, prefix);
    assert.ok(target.startsWith(step.displayedText));
    assert.ok(step.displayedText.isWellFormed());
    assert.equal(splitStableMarkdownPrefix(target).stable, "");
    state = step.state;
  }
  const finished = markdown + "\n~~~\n\n正文";
  const end = stepSmoothStream(state, finished, state.lastFrameMs!, { instant: true });
  assert.equal(end.displayedText, finished);
  assert.equal(end.active, false);
  assert.match(splitStableMarkdownPrefix(finished).stable, /正在写入/);
});
