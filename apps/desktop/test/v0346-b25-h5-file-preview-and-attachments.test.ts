/**
 * Permanent deterministic regression suite for Atmamis v0.3.46-beta.25 (T-069) H5 / HarmonyOS parity:
 * - Real compiled `<MobileAttachmentChipWeb />` + `resolveWebAttachmentMeta` helper
 * - Clickable file-type icon badges, uppercase extension pills, basename extraction (zero raw paths), zero emoji
 * - Mobile H5 Workbench & attachment chip touch-target CSS contracts (`app.css`, `file-preview.css`, `chat-tools.css`, `mobile-parity.css`)
 *
 * Runs cleanly via:
 *   pnpm --dir apps/desktop exec node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test test/v0346-b25-h5-file-preview-and-attachments.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const EMOJI_RE = /\p{Extended_Pictographic}/u;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const ext of [".tsx", ".ts", "/index.ts"]) {
        const candidate = new URL(base.href + ext);
        try {
          readFileSync(fileURLToPath(candidate));
          return { url: candidate.href, shortCircuit: true };
        } catch {
          // try next extension
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { MobileAttachmentChipWeb, resolveWebAttachmentMeta } = await import(
  "../src/mobile/MobileAttachmentChipWeb.tsx"
);

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readStyle = (rel: string) => readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");

describe("v0.3.46-beta.25 T-069: H5 / HarmonyOS File Preview & Attachment Chips Parity", () => {
  test("1. resolveWebAttachmentMeta classifies all major file types cleanly and strips directory prefixes", () => {
    const cases: Array<[string, string, string, string]> = [
      ["/workspace/demo/docs/spec.pdf", "spec.pdf", "PDF", "pdf"],
      ["/workspace/demo/src/App.tsx", "App.tsx", "TSX", "code"],
      ["/workspace/demo/README.md", "README.md", "MD", "doc"],
      ["/workspace/demo/hero.webp", "hero.webp", "WEBP", "image"],
      ["/workspace/demo/demo.mp4", "demo.mp4", "MP4", "video"],
      ["/workspace/demo/voice.m4a", "voice.m4a", "M4A", "audio"],
      ["/workspace/demo/metrics.xlsx", "metrics.xlsx", "XLSX", "table"],
      ["/workspace/demo/review.pptx", "review.pptx", "PPTX", "slides"],
      ["C:\\workspace\\demo\\bundle.zip", "bundle.zip", "ZIP", "archive"],
      ["Makefile", "Makefile", "", "other"],
    ];

    for (const [input, expectedName, expectedExt, expectedCat] of cases) {
      const meta = resolveWebAttachmentMeta(input);
      assert.equal(meta.name, expectedName);
      assert.equal(meta.extLabel, expectedExt);
      assert.equal(meta.category, expectedCat);
      assert.equal(EMOJI_RE.test(meta.name), false);
    }
  });

  test("2. Real rendered <MobileAttachmentChipWeb /> renders clickable button vs static chip with FileTypeIcon, ext badge, and zero emoji", () => {
    const clickableHtml = renderToStaticMarkup(
      React.createElement(MobileAttachmentChipWeb, {
        label: "/workspace/demo/reports/architecture-v2.pdf",
        target: "/workspace/demo/reports/architecture-v2.pdf",
        onOpenFile: () => {},
      }),
    );
    assert.ok(clickableHtml.startsWith("<button"), "clickable attachment chip must render semantic <button>");
    assert.ok(clickableHtml.includes('data-category="pdf"'));
    assert.ok(clickableHtml.includes("architecture-v2.pdf"));
    assert.ok(clickableHtml.includes(">PDF<"));
    assert.equal(clickableHtml.includes(">/workspace/demo/reports/"), false, "chip text must not display ugly raw folder path");
    assert.ok(clickableHtml.includes("<svg"), "must render crisp vector FileTypeIcon + chevron SVG");
    assert.equal(EMOJI_RE.test(clickableHtml), false);

    const staticHtml = renderToStaticMarkup(
      React.createElement(MobileAttachmentChipWeb, {
        label: "notes.tsx",
      }),
    );
    assert.ok(staticHtml.startsWith("<span"), "non-clickable attachment chip must render static <span>");
    assert.ok(staticHtml.includes("is-static"));
    assert.ok(staticHtml.includes('data-category="code"'));
    assert.ok(staticHtml.includes(">TSX<"));
    assert.equal(EMOJI_RE.test(staticHtml), false);
  });

  test("3. H5 / HarmonyOS mobile file preview & attachment CSS enforce comfortable touch targets and responsive narrow layout", () => {
    const appCss = readStyle("src/styles/app.css");
    const previewCss = readStyle("src/styles/file-preview.css");
    const chatToolsCss = readStyle("src/styles/chat-tools.css");
    const mobileParityCss = readStyle("src/styles/mobile-parity.css");

    assert.ok(/\.wb-shell\.mobile\s+\.tree-row\s*\{[\s\S]*?min-height:\s*42px/.test(appCss), "H5 mobile file tree rows must have >=42px touch height");
    assert.ok(/\.wb-shell\.mobile\s+\.viewer-head\s*\{[\s\S]*?flex-wrap:\s*wrap/.test(appCss), "H5 mobile file viewer header must wrap cleanly on narrow screens");
    assert.ok(/\.wb-shell\.mobile\s+\.pk-pv-bar\b/.test(previewCss), "H5 mobile rich preview toolbar must define responsive narrow rules");
    assert.ok(/\.chat-att-ext\b/.test(chatToolsCss), "H5/Desktop attachment chip must style semantic extension badge");
    assert.ok(/\.mp-shell\s+\.chat-att-chip\s*\{[\s\S]*?min-height:\s*36px/.test(mobileParityCss), "H5 mobile attachment chips must enlarge touch target to >=36px");
  });
});
