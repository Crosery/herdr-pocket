import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const SHOTS_DIR = join(tmpdir(), "b33-contextual-hud-shots");

function buildProbeEntry(): string {
  return `
import React, { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import { ModifierChordHud } from "/src/shell/ModifierChordHud.tsx";

const rootEl = document.getElementById("root") || (() => {
  const d = document.createElement("div");
  d.id = "root";
  document.body.appendChild(d);
  return d;
})();
const root = createRoot(rootEl);
let seq = 0;

function Stage({ surface, chord }) {
  return h("div", {
    style: {
      position: "fixed",
      inset: 0,
      background: "var(--page)",
      color: "var(--ink)",
      display: "flex",
      flexDirection: "column",
      padding: "28px 32px",
      boxSizing: "border-box",
    },
  },
    h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "18px" } },
      h("h2", { style: { margin: 0, fontSize: "18px", fontWeight: 800 } }, "Atmamis · 快捷键 HUD 上下文预览"),
      h("span", { style: { fontSize: "12px", color: "var(--muted)" } }, "surface=" + surface + " · chord=" + chord),
    ),
    h("div", {
      style: {
        flex: 1,
        borderRadius: "14px",
        border: "1px solid var(--divider)",
        background: "var(--surface-2)",
        display: "grid",
        placeItems: "center",
        color: "var(--muted)",
        fontSize: "13px",
      },
    }, "模拟工作区背景（下方展示毛玻璃 ⌘ 引导层，且层级高于 Popover）"),
    h("div", {
      className: "pk-select-content",
      "data-testid": "popover-probe",
      style: { position: "fixed", left: "24px", bottom: "56px", padding: "8px 12px", fontSize: "12px" },
    }, "Popover (var(--z-popover))"),
    h(ModifierChordHud, { surfaceOverride: surface, chordOverride: chord }),
  );
}

window.run = {
  render(surface, chord, theme) {
    document.documentElement.setAttribute("data-theme", theme);
    document.documentElement.setAttribute("data-active-surface", surface);
    root.render(h(Stage, { key: ++seq, surface, chord }));
  },
  audit() {
    const sheet = document.querySelector('[data-testid="modifier-chord-sheet"]');
    const hud = document.querySelector('.v3-chord-hud');
    const pop = document.querySelector('[data-testid="popover-probe"]');
    const pill = document.querySelector('[data-testid="modifier-chord-surface-pill"]');
    const sr = sheet.getBoundingClientRect();
    const hr = hud.getBoundingClientRect();
    return {
      sheetInViewport: sr.left >= -0.5 && sr.right <= innerWidth + 0.5 && sr.top >= -0.5 && sr.bottom <= innerHeight + 0.5,
      hudInViewport: hr.left >= -0.5 && hr.right <= innerWidth + 0.5 && hr.top >= -0.5 && hr.bottom <= innerHeight + 0.5,
      sheetZ: Number(getComputedStyle(sheet).zIndex),
      hudZ: Number(getComputedStyle(hud).zIndex),
      popZ: Number(getComputedStyle(pop).zIndex),
      surfacePill: pill?.textContent || "",
      text: sheet.textContent || "",
      overflowPx: Math.max(0, Math.round(document.documentElement.scrollWidth - document.documentElement.clientWidth)),
    };
  },
};
`;
}

async function saveShot(page: { send: (m: string, p?: Record<string, unknown>) => Promise<{ data?: string }> }, name: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  const shot = await page.send("Page.captureScreenshot", { format: "png" });
  if (shot?.data) writeFileSync(join(SHOTS_DIR, name), Buffer.from(shot.data, "base64"));
}

describe("Round 2 real Chromium verification: context-aware ModifierChordHud (Light & Dark)", () => {
  test("Assistant, Workspace Chat, and Settings HUDs render crisp frosted cards above popovers with zero clipping", async (t) => {
    await runRendererProbe(
      t,
      {
        entry: buildProbeEntry(),
        entries: ["src/shell/ModifierChordHud.tsx", "src/lib/contextualShortcutHints.ts"],
      },
      async (page) => {
        await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 760, deviceScaleFactor: 1, mobile: false });
        for (const surface of ["assistant", "workspace-chat", "settings"] as const) {
          for (const theme of ["light", "dark"] as const) {
            await page.evalJson(`window.run.render(${JSON.stringify(surface)}, "Mod", ${JSON.stringify(theme)})`);
            await page.waitFor(`document.querySelector('[data-testid="modifier-chord-sheet"]')?.getAttribute("data-surface") === ${JSON.stringify(surface)}`);
            await page.evalJson("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
            const res = await page.evalJson<{
              sheetInViewport: boolean;
              hudInViewport: boolean;
              sheetZ: number;
              hudZ: number;
              popZ: number;
              surfacePill: string;
              text: string;
              overflowPx: number;
            }>("window.run.audit()");
            assert.equal(res.sheetInViewport, true, `${surface}/${theme} sheet clipped`);
            assert.equal(res.hudInViewport, true, `${surface}/${theme} hud clipped`);
            assert.ok(res.sheetZ > res.popZ, `${surface}/${theme} sheetZ (${res.sheetZ}) must > popZ (${res.popZ})`);
            assert.ok(res.hudZ > res.popZ, `${surface}/${theme} hudZ (${res.hudZ}) must > popZ (${res.popZ})`);
            assert.equal(res.overflowPx, 0, `${surface}/${theme} horizontal overflow`);
            if (surface === "assistant") {
              assert.equal(res.surfacePill, "主助理");
              assert.equal(res.text.includes("向右分屏"), false, "Assistant HUD must hide splitRight");
              assert.equal(res.text.includes("分屏/标签/主题"), false, "Assistant HUD must not label ⇧ as split/tabs");
              assert.equal(res.text.includes("导航/主题"), true, "Assistant HUD should label ⇧ as 导航/主题");
            } else if (surface === "workspace-chat") {
              assert.equal(res.surfacePill, "对话工作区");
              assert.equal(res.text.includes("向右分屏"), true, "Workspace HUD must include splitRight");
            } else if (surface === "settings") {
              assert.equal(res.surfacePill, "设置");
              assert.equal(res.text.includes("向右分屏"), false, "Settings HUD must hide splitRight");
            }
            await saveShot(page, `hud-${surface}-${theme}.png`);
          }
        }
      },
    );
  });
});
