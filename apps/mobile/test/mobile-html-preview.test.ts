import assert from "node:assert/strict";
import test from "node:test";
import { parseHtmlToDocBlocks } from "../src/lib/filePreview.ts";

const sample = '<!doctype html><html lang="zh"><head><style>.hero{display:grid;padding:12px}</style></head><body class="hero"><h2>Layout</h2><svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg></body></html>';
const load = () => import("../src/lib/mobileHtmlPreview.ts");

async function source(file: string) {
  const fs = "node:fs/promises";
  return (await import(fs)).readFile(new URL(file, import.meta.url), "utf8") as Promise<string>;
}

test("HTML preview preserves the visual page instead of flattening CSS grid and inline SVG to a heading", async () => {
  assert.equal(parseHtmlToDocBlocks(sample).blocks.length, 1);
  const view = await source("../src/components/MobileRichPreviewRenderers.tsx");
  assert.ok(view.includes("<NativeHtmlPreview"), "HTML preview only mounts text blocks");
  const { prepareMobileHtml } = await load();
  const doc = prepareMobileHtml(sample);
  for (const content of ['lang="zh"', '.hero{display:grid;padding:12px}', 'class="hero"', '<h2>Layout</h2>', '<svg viewBox="0 0 10 10">', '<rect width="10" height="10"']) {
    assert.ok(doc.html.includes(content), content);
  }
  assert.ok(doc.html.indexOf("Content-Security-Policy") < doc.html.indexOf(".hero"));
  assert.ok(doc.html.includes("width=device-width"));
});

test("static document keeps raster images, CSS and SVG fragments without navigation, scripts, forms, external loads or file paths", async () => {
  const { prepareMobileHtml } = await load();
  const doc = prepareMobileHtml(`<META http-equiv="refresh" content="0;url=https://example.com"><base href="file:///tmp/">
    <link rel="preconnect" href="https://example.com"><script>window.alert(1)</script>
    <iframe src="https://example.com"></iframe><img src="file:///tmp/a.png"><img src=//example.com/x>
    <a href="https://example.com" target="_blank" onclick="bad()">Text</a><form action="https://example.com"><input type="file"></form>
    <img src="data:image/png;base64,AQID" srcset="https://example.com/a" onerror="bad()">
    <svg><use href="#logo"/></svg><p title="a > b">End</p>`);
  assert.deepEqual(doc.paths, []);
  assert.ok(doc.html.includes("default-src 'none'") && doc.html.includes("base-uri 'none'") && doc.html.includes("form-action 'none'"));
  assert.ok(doc.html.includes("img-src data:") && doc.html.includes("style-src 'unsafe-inline'"));
  assert.ok(doc.html.includes("data:image/png;base64,AQID") && doc.html.includes('href="#logo"'));
  assert.ok(doc.html.includes("Text") && doc.html.includes("End"));
  assert.equal(/<script|<iframe|<link|<form|<input|onclick|onerror|srcset|https?:|file:|example\.com|window\.alert|http-equiv="refresh"/i.test(doc.html), false);
});

test("workspace image loading deduplicates relative destinations, preserves URI encoding and discards non-raster returns", async () => {
  const { prepareMobileHtml, resolveMobileHtmlImages } = await load();
  const doc = prepareMobileHtml(`<img src="./images/one%20two.png"><img src=./images/one%20two.png><img src='local.jpg'><img src="broken.png">
    <img src="/abs.png"><img src="content://example.com/a.png"><img src="%2F%2Fexample.com/a.png"><img src="data:image/svg+xml;base64,AQID">
    <img src="%68ttps%3A%2F%2Fexample.com/a.png"><img src="C:\\images\\a.png"><img src="bad%00.png"><img src="unknown://path">`);
  assert.deepEqual(doc.paths, ["./images/one%20two.png", "local.jpg", "broken.png"]);
  const requested: string[] = [];
  const html = await resolveMobileHtmlImages(doc, async (path) => {
    requested.push(path);
    if (path === "broken.png") throw new Error("missing");
    return path === "local.jpg" ? "https://example.com/a" : "data:image/png;base64,AQID";
  }, new AbortController().signal);
  assert.deepEqual(requested.sort(), doc.paths.slice().sort());
  assert.equal(html.match(/data:image\/png;base64,AQID/g)?.length, 2);
  assert.equal(html.includes("https://"), false);
});

test("image work stays bounded, abort and deadline release stalled documents", async () => {
  const { prepareMobileHtml, resolveMobileHtmlImages, MOBILE_HTML_IMAGE_LIMIT } = await load();
  const doc = prepareMobileHtml(Array.from({length: 1000}, (_, i) => `<img src="${i}.png">`).join(""));
  assert.equal(doc.paths.length, MOBILE_HTML_IMAGE_LIMIT);
  const ctrl = new AbortController();
  let started = 0;
  const pending = resolveMobileHtmlImages(doc, () => { started++; return new Promise(() => {}); }, ctrl.signal);
  ctrl.abort();
  assert.equal(await pending, doc.html);
  assert.ok(started <= 2);
  const stalled = await resolveMobileHtmlImages(doc, () => new Promise(() => {}), new AbortController().signal, 1);
  assert.equal(stalled, doc.html);
});

test("both native views load in-memory HTML with script, file, network and navigation restrictions", async () => {
  const root = "../modules/pocket-native/";
  const android = "android/src/main/java/dev/crosery/pocket/";
  const kt = await source(root + android + "PocketHtmlPreview.kt");
  const swift = await source(root + "ios/PocketHtmlPreview.swift");
  for (const setting of ["javaScriptEnabled = false", "allowFileAccess = false", "allowContentAccess = false", "blockNetworkLoads = true", "shouldOverrideUrlLoading", "shouldInterceptRequest", "loadDataWithBaseURL", "destroy()"])
    assert.ok(kt.includes(setting), setting);
  for (const setting of ["allowsContentJavaScript = false", "nonPersistent()", "WKContentRuleListStore", "decidePolicyFor", "loadHTMLString", "baseURL: nil"])
    assert.ok(swift.includes(setting), setting);
  for (const file of [android + "PocketNativeModule.kt", "ios/PocketNativeModule.swift"]) {
    const mod = await source(root + file);
    assert.ok(mod.includes('View(PocketHtmlPreview') && mod.includes('Prop("html")') && mod.includes('Events("onPreviewError")'));
  }
});

test("comments cannot schedule image reads and page styles respect their requested media", async () => {
  const { prepareMobileHtml, mobileHtmlFallback } = await load();
  const doc = prepareMobileHtml(`<!-- <img src="hidden.png"> --><style media="print">body{display:none}</style><h2>Visible</h2><a href="https://example.com">Link</a>`);
  assert.deepEqual(doc.paths, []);
  assert.ok(doc.html.includes('<style media="print">body{display:none}</style>'));
  const fallback = mobileHtmlFallback(`${doc.html}<img src="https://example.com/logo.png"><p><a href="https://example.com">Read</a></p>`);
  assert.ok(fallback && JSON.stringify(fallback.blocks).includes("Visible"));
  assert.equal(JSON.stringify(fallback).includes("example.com"), false);
});
