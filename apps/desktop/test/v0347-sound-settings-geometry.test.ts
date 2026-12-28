import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { findHeadlessChromeBinary, HeadlessCdpSession } from "./_headlessBrowserHelper.mjs";

test("sound settings keep two lines of scaled text separate and switches reachable", async t => {
  const root = path.resolve(import.meta.dirname, "..");
  const vite = await createServer({
    root, configFile: false, logLevel: "error",
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
    resolve: { alias: { "@herdr-pocket/protocol": path.resolve(root, "../../packages/protocol/src/index.ts") } },
  });
  t.after(() => vite.close());
  const { NotificationsPane } = await vite.ssrLoadModule("/src/views/settings/Panes.tsx");
  const { ToastProvider } = await vite.ssrLoadModule("/src/components/PocketUI.tsx");
  const body = renderToStaticMarkup(h(ToastProvider, null, h(NotificationsPane)));
  const sheets = await Promise.all(["tokens", "app", "settings-frame"].map(async sheet =>
    (await vite.ssrLoadModule("/src/styles/" + sheet + ".css?inline")).default));
  const labels = ["窗口聚焦时静默系统通知", "仅长耗时任务完成时响铃"];
  for (const label of labels) assert.ok(body.includes(label));

  const bin = findHeadlessChromeBinary();
  if (!bin) return t.skip("Geometry requires a browser");
  const cdp = await HeadlessCdpSession.launch(bin);
  t.after(() => cdp.close());
  await cdp.setViewport(960, 720);
  await cdp.evalJson(`(() => {
    document.documentElement.lang = "zh-CN";
    document.head.appendChild(document.createElement("style")).textContent = ${JSON.stringify(sheets.join("\n"))};
    document.body.innerHTML = '<main class="settings-frame"><nav class="sf-nav"></nav><section class="sf-main"><div class="sf-body tinted"><div class="sf-page"></div></div></section></main>';
    document.querySelector(".sf-page").innerHTML = ${JSON.stringify(body)};
    return true;
  })()`);
  for (const theme of ["light", "dark"]) for (const scale of [1, 1.6]) for (const label of labels) {
    const result = await cdp.evalJson(`(async () => {
      document.documentElement.dataset.theme = "${theme}";
      document.documentElement.style.setProperty("--ts", "${scale}");
      const control = document.querySelector('button[aria-label="${label}"]');
      const row = control.closest(".set-row");
      const text = row.querySelector(".set-about");
      const style = getComputedStyle(text);
      await document.fonts.ready;
      // Font fallback varies on minimal CI images. If the hint happens to fit,
      // use half its measured width to exercise the same wrap regardless of face.
      if (${scale} > 1 && text.offsetHeight <= Math.ceil(parseFloat(style.lineHeight))) {
        const range = document.createRange();
        range.selectNodeContents(text);
        text.style.maxInlineSize = range.getBoundingClientRect().width / 2 + "px";
      }
      row.scrollIntoView({block:"center", behavior:"instant"});
      const box = control.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      // Convert the computed color-mix() background as rendered, not a theme token.
      const ctx = document.createElement("canvas").getContext("2d");
      const luminance = (...layers) => {
        for (const layer of layers) {
          ctx.fillStyle = layer;
          ctx.fillRect(0, 0, 1, 1);
        }
        const [r,g,b] = [...ctx.getImageData(0, 0, 1, 1).data].slice(0,3).map(n => n/255)
          .map(v => v <= .04045 ? v/12.92 : ((v+.055)/1.055)**2.4);
        return .2126*r + .7152*g + .0722*b;
      };
      const bg = luminance(...[".settings-frame",".sf-body"].map(s => getComputedStyle(document.querySelector(s)).backgroundColor));
      const fg = luminance(style.color);
      return {
        contrast: (Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05),
        hit: control.contains(hit), clipped: text.scrollWidth > text.clientWidth,
        font: parseFloat(style.fontSize), line: parseFloat(style.lineHeight),
        multiline: text.offsetHeight > parseFloat(style.lineHeight) + 1,
      };
    })()`);
    assert.ok(result.hit && !result.clipped, JSON.stringify({ label, ...result }));
    assert.ok(result.contrast >= 4.5, JSON.stringify({ theme, label, ...result }));
    assert.ok(result.line >= result.font, JSON.stringify({ label, ...result }));
    if (scale > 1) assert.ok(result.font > 18, "scaled text must not shrink into the original 18px line");
    if (scale > 1) assert.ok(result.multiline, JSON.stringify({ label, ...result }));
  }
});
