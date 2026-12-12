import assert from "node:assert/strict";
import test from "node:test";
import * as layout from "../src/lib/layoutMetrics.ts";

async function component(name: string) {
  const spec: string = "node:fs";
  const fs = (await import(spec)) as { readFileSync(path: URL, encoding: string): string };
  return fs.readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
}

test("usage and peer actions have separate touch targets, including at narrow widths", async () => {
  const size = layout.MOBILE_ACTION_SIZE;
  assert.ok(size >= 48);
  for (const width of [300, 320, 360, 390, 430, 768]) {
    for (const scale of [1, 1.3, 1.5, 1.6]) {
      const { outerMargin } = layout.computeComposerBarMetrics(width, scale);
      const titleRoom = width - 2 * outerMargin - 2 * 12 - 2 - 16 - 3 * 6 - 2 * size;
      assert.ok(titleRoom >= 4 * 13.5 * scale, `${width}pt @ ${scale}`);
    }
  }
  const source = await component("detail");
  const header = source.slice(source.indexOf("const usageCardNode ="), source.indexOf("<ScrollView", source.indexOf("const usageCardNode =")));
  assert.equal(header.match(/style=\{usageActionStyle\}/g)?.length, 2);
  assert.ok(!/hitSlop=/.test(header));
  const row = await component("PeerMessageRow");
  assert.ok(/accessibilityState=\{\{ expanded: reply/.test(row));
  assert.ok(/width: MOBILE_ACTION_SIZE/.test(row));
});

test("provider alerts stay with the selected quota, with separate reset text and an unclipped label", async () => {
  const source = await component("detail");
  const card = source.slice(source.indexOf("const usageCardNode ="), source.indexOf("</ScrollView>", source.indexOf("const usageCardNode =")));
  const tabs = card.indexOf('accessibilityRole="tab"');
  const alert = card.indexOf('accessibilityRole="alert"');
  const bars = card.indexOf("current.bars.map");
  assert.ok(tabs >= 0 && tabs < alert && alert < bars);
  assert.ok(!/numberOfLines/.test(card.slice(alert, bars)));
  assert.ok(/name="lightning-bolt"/.test(card));
  assert.ok(/<ModelBrandIcon model=\{usageModel\}/.test(card));
  assert.equal(card.match(/fmtPctClean\(cacheHitPct\)/g)?.length, 1);
  assert.equal(layout.quotaResetLabel(""), "");
  assert.equal(layout.quotaResetLabel("即将重置"), "即将重置");
  assert.equal(layout.quotaResetLabel("4h2m"), "4h2m 后重置");
});
