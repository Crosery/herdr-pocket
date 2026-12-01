import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "" };
    }
    if (/\.(?:png|webp|svg|jpg|jpeg)$/.test(url)) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url.endsWith(".tsx") && !url.includes("/node_modules/")) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const {
  attachmentTokenGlyphs,
  composeTextWithAttachments,
  formatAttachmentPlaceholder,
  nextAttachmentPlaceholderIndex,
  parseAttachmentPlaceholder,
  splitComposerAttachmentTokens,
  stripAttachmentPlaceholders,
} = await import("../src/lib/chatImages.ts");
const { DropRail } = await import("../src/components/DropRail.tsx");

test("a staged video gets a [视频 #n] token that stays a token, strips and resolves like images", () => {
  const token = formatAttachmentPlaceholder("video", 1);
  assert.equal(token, "[视频 #1]");
  assert.equal(formatAttachmentPlaceholder("image", 2), "[图片 #2]");
  assert.equal(formatAttachmentPlaceholder("pdf", 3), "[文件 #3]");
  assert.deepEqual(parseAttachmentPlaceholder(token), { label: "视频", kind: "video", index: 1 });
  assert.deepEqual(splitComposerAttachmentTokens(`看 ${token} 这段录屏`), [
    { kind: "text", text: "看 " },
    { kind: "token", text: "[视频 #1]", attKind: "video" },
    { kind: "text", text: " 这段录屏" },
  ]);
  assert.equal(nextAttachmentPlaceholderIndex([token], ""), 2);
  assert.equal(stripAttachmentPlaceholders(`${token} 这段录屏`), "这段录屏");
  assert.equal(
    composeTextWithAttachments(`看 ${token} 这段录屏`, [{ placeholder: token, path: "/tmp/demo/clip.mp4" }]),
    "看 /tmp/demo/clip.mp4 这段录屏",
  );
});

test("video token glyph runs rebuild the exact token (no caret drift)", () => {
  for (const n of [1, 9, 42]) {
    const token = formatAttachmentPlaceholder("video", n);
    const g = attachmentTokenGlyphs(token);
    assert.ok(g, token);
    assert.equal(g.open + g.label + g.gap + g.hash + g.num + g.close, token);
    assert.equal(g.label, "视频");
  }
});

test("DropRail tags a staged video 视频 #n like its inline token, not 图片", () => {
  const tagOf = (kind: "image" | "video", placeholder: string) => {
    const html = renderToStaticMarkup(
      React.createElement(DropRail, {
        items: [{ id: "a1", sig: "s1", name: kind === "video" ? "clip.mp4" : "shot.png", mime: "", size: 1, kind, previewUrl: "blob:demo", placeholder }],
        onRemove: () => {},
      }),
    );
    return /class="hp-drop-index num"[^>]*>([^<]*)</.exec(html)?.[1]?.trim();
  };
  assert.equal(tagOf("video", formatAttachmentPlaceholder("video", 1)), "视频");
  assert.equal(tagOf("image", formatAttachmentPlaceholder("image", 2)), "图片");
  // A draft saved before v0.2.74 keeps its 文件 token; the tag follows the token.
  assert.equal(tagOf("video", "[文件 #3]"), "文件");
});
