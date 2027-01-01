import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import desktopConfig from "../vite.config.ts";

const fromDesktop = createRequire(import.meta.url);
const fromDiagram = createRequire(fromDesktop.resolve("mermaid"));
const fromEditor = createRequire(fromDesktop.resolve("monaco-editor"));

for (const mode of ["production", "harmony", "web"]) {
  test(`${mode}: lazy renderer dependencies and the scanner do not join startup vendor chunks`, () => {
    const output = desktopConfig({ command: "build", mode }).build?.rollupOptions?.output;
    assert.ok(output && !Array.isArray(output) && typeof output.manualChunks === "function");
    const choose = output.manualChunks;
    const meta = { getModuleInfo: () => null, getModuleIds: () => [].values() };
    const parser = fileURLToPath(import.meta.resolve("marked"));
    const encoder = fromDesktop.resolve("qrcode/lib/browser.js");
    const lazy = [
      fromDesktop.resolve("jsqr"),
      fromDiagram.resolve("katex"),
      fromDiagram.resolve("dompurify"),
      fromEditor.resolve("dompurify"),
      // A deduplicated copy shared with desktop would legitimately be eager.
      ...[fromDiagram, fromEditor].map(req => req.resolve("marked")).filter(id => id !== parser),
    ];
    for (const separator of ["/", "\\"]) {
      const chunk = (id: string) => choose(id.replace(/[\\/]/g, separator), meta);
      assert.equal(chunk(parser), "vendor-markdown");
      assert.equal(chunk(encoder), "vendor-qr");
      const eager = new Set([chunk(parser), chunk(encoder)]);
      assert.deepEqual(lazy.filter(id => eager.has(chunk(id))), []);
    }
  });
}
