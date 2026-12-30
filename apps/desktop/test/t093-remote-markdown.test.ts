import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { Children, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

// The desktop test loader handles plain TypeScript. Add only the JSX transform
// for the actual UI modules under test; no app startup or browser is needed.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const file = new URL(specifier, context.parentURL);
      if (!existsSync(file) && !existsSync(new URL(file.href + ".ts")) && existsSync(new URL(file.href + ".tsx"))) {
        return { url: file.href + ".tsx", shortCircuit: true };
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", source: "export default ''", shortCircuit: true };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      fileName: new URL(url).pathname,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", shortCircuit: true, source: outputText };
  },
});

const { RichMarkdown, createStreamingMarkdownRenderer, getMarkdownParseCacheStatsForTest } = await import("../src/lib/markdown.tsx");
const { RemoteMarkdownLink } = await import("../src/lib/MarkdownCode.tsx");
const { RemoteLinkScope } = await import("../src/lib/inAppLinkRouter.ts");
const scope = { deviceId: "source-device", agentKey: "source-agent" };
const variants = ["chat", "document"] as const;
type Variant = typeof variants[number];

function render(text: string, variant: Variant, remote = true, resolveAssetUrl?: (path: string) => string) {
  const content = createElement(RichMarkdown, { text, variant, resolveAssetUrl, onOpenFile: () => assert.fail("eager file open") });
  return renderToStaticMarkup(remote ? createElement(RemoteLinkScope, { ...scope, children: content }) : content);
}

function assertNoNativeTarget(html: string) {
  assert.doesNotMatch(html, /\s(?:href|src|srcset)=/i);
  assert.doesNotMatch(html, /title="[^"]*\?/);
}

for (const variant of variants) {
  test(`remote ${variant}: sanitized markup cache is isolated in both directions`, () => {
    for (const firstRemote of [true, false]) {
      const text = `[open](localhost:3000/path?first=${firstRemote}#part)`;
      const before = getMarkdownParseCacheStatsForTest();
      for (const remote of [firstRemote, !firstRemote, firstRemote]) {
        const html = render(text, variant, remote);
        if (remote) {
          assertNoNativeTarget(html);
          assert.match(html, /role="link"[^>]*>open<\/a>/);
        } else {
          // The local allowlist rejects an unknown URL scheme.
          assert.doesNotMatch(html, /role="link"| href=/);
        }
      }
      const after = getMarkdownParseCacheStatsForTest();
      assert.equal(after.misses - before.misses, 2);
      assert.equal(after.hits - before.hits, 1);
    }
  });

  test(`remote ${variant}: images and picture sources never preload network resources`, () => {
    const url = "https://pocket.example.com/poster.png?view=full#preview";
    for (const text of [
      `![poster](${url} "${url}")`,
      `<picture><source srcset="${url}"><img src="${url}" alt="poster"></picture>`,
      `[![poster](${url})](${url})`,
      "![poster](assets/poster.png)",
    ]) {
      const html = render(text, variant, true, () => url);
      assertNoNativeTarget(html);
      assert.equal(html.match(/role="link"/g)?.length, 1);
      assert.match(html, /poster/);
    }
    assert.match(render(`![poster](${url})`, variant, false), /<img [^>]*src="https:/);
    assert.match(render("![poster](assets/poster.png)", variant, true, () => "blob:preview"), /src="blob:preview"/);
  });

  test(`remote ${variant}: explicit links, prose and code expose only authorization controls`, () => {
    const url = "http://[::1]:3000/docs?view=full#preview";
    for (const text of [
      `[preview](${url} "${url}")`,
      "入口：:3000/docs?view=full#preview。",
      "`localhost:3000/docs?view=full#preview`",
      ["```text", "GET " + url, "```"].join("\n"),
      "[file](file:///workspace/demo/README.md)",
    ]) {
      const html = render(text, variant);
      assertNoNativeTarget(html);
      assert.match(html, /role="link"/);
      if (text.startsWith("```")) assert.match(html, /class="md-pre-open"/);
    }
    for (const text of ["[blocked](//pocket.example.com:3000)", "![blocked](//pocket.example.com:3000/image)", "[blocked](javascript:alert)"]) {
      const html = render(text, variant);
      assertNoNativeTarget(html);
      assert.doesNotMatch(html, /role="link"/);
    }
    assert.match(render("[local](https://pocket.example.com/docs)", variant, false), /href="https:/);
  });
}

// The destination must not be put in a DOM attribute. Inspect the actual link
// elements compiled for the live single-paragraph tail, before React renders it.
function linkTargets(text: string): string[] {
  const stream = createStreamingMarkdownRenderer({ source: scope });
  const targets: string[] = [];
  function visit(node: ReactNode) {
    Children.forEach(node, child => {
      if (!isValidElement<{ target: string; children?: ReactNode }>(child)) return;
      if (child.type === RemoteMarkdownLink) targets.push(child.props.target);
      else visit(child.props.children);
    });
  }
  visit(stream(text).props.value);
  return targets;
}

test("remote GFM: only bare URLs stop before CJK punctuation; encoded and explicit destinations survive", () => {
  const base = "http://127.0.0.1:8080/demo/audio.html";
  const escaped = base + encodeURIComponent("。");
  for (const url of [base, escaped, base + "?play=a%2Fb&mode=all#take", base + "#intro"]) {
    for (const suffix of ["。", "）", "，", "！", "。下一段"]) {
      const text = "试听 " + url + suffix;
      assert.deepEqual(linkTargets(text), [url]);
      for (const variant of variants) {
        const html = render(text, variant);
        assertNoNativeTarget(html);
        assert.ok(html.includes("</a>" + suffix), html);
      }
    }
  }
  assert.deepEqual(linkTargets(`[试听](${base}。)`), [escaped]);
  assert.deepEqual(linkTargets(`[已转义](${escaped})`), [escaped]);
  assert.deepEqual(linkTargets(`试听 ${base}，再听 ${escaped}。`), [base, escaped]);
});

test("remote files: missing image bytes and inline paths offer source preview without a local opener", () => {
  for (const variant of variants) {
    for (const text of [
      "![封面](assets/poster.png)", "![封面](/workspace/demo/poster.png)",
      "![封面](file:///workspace/demo/poster.png)", "`assets/poster.png`",
      "[试听](file:///workspace/demo/preview.mp3)", "音频 /workspace/demo/preview.mp3",
    ]) {
      const content = createElement(RichMarkdown, { text, variant, basePath: "docs/README.md" });
      const html = renderToStaticMarkup(createElement(RemoteLinkScope, { ...scope, children: content }));
      assertNoNativeTarget(html);
      assert.match(html, /role="link"/);
      assert.match(html, /打开来源设备上的文件/);
    }
  }
});
