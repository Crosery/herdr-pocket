import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleHtmlForRelay } from "../src/portal/p2pFiles.ts";

test("relay rejects oversized HTML before bundling and still preserves complete in-budget documents", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-html-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = "report.html";
  const file = join(dir, path);
  const html = `<img src="data:image/png;base64,${"a".repeat(5 * 1024 * 1024)}"><p>最后一行</p>`;
  writeFileSync(file, html);
  assert.equal((await bundleHtmlForRelay(dir, { path }, {})).html, html);
  truncateSync(file, 12 * 1024 * 1024 + 1);
  await assert.rejects(bundleHtmlForRelay(dir, { path }, {}), /上限/);
  truncateSync(file, 0);
  assert.equal((await bundleHtmlForRelay(dir, { path }, {})).html, "");
});

test("relay checks expanded assets, not just the raw file sizes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-html-assets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = "page.htm";
  const mib = 1024 * 1024;
  writeFileSync(join(dir, path), "a".repeat(12 * mib));
  assert.equal((await bundleHtmlForRelay(dir, { path }, {})).html.length, 12 * mib);
  writeFileSync(join(dir, path), `<img src="figure.png">` + "a".repeat(8 * mib));
  writeFileSync(join(dir, "figure.png"), Buffer.alloc(3.5 * mib));
  await assert.rejects(bundleHtmlForRelay(dir, { path }, {}), /上限/);
  writeFileSync(join(dir, "figure.png"), "abc");
  assert.ok((await bundleHtmlForRelay(dir, { path }, {})).html.startsWith('<img src="data:image/png;base64,YWJj">'));
});
