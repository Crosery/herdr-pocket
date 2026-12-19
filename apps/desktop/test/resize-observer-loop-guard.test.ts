import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_SRC = path.resolve(HERE, "../src");

describe("ResizeObserver loop prevention guards across AssistantView, composerKeys, StatusQuotaStrip & AgentUsageCard", () => {
  it("AssistantView defers DOM style & state writes in ResizeObserver via requestAnimationFrame", () => {
    const src = readFileSync(path.join(DESKTOP_SRC, "views/AssistantView.tsx"), "utf8");
    const roIdx = src.indexOf("const ro = new ResizeObserver(() => {");
    assert.ok(roIdx >= 0, "AssistantView must keep ResizeObserver wiring");
    const block = src.slice(roIdx, roIdx + 480);
    assert.match(block, /requestAnimationFrame/, "AssistantView ResizeObserver must defer layout writes via rAF");
    assert.match(src.slice(Math.max(0, roIdx - 900), roIdx), /getPropertyValue\("--asst-composer-clearance"\)/);
  });

  it("composerKeys defers textarea height mutation inside ResizeObserver via requestAnimationFrame and cancels on disconnect", () => {
    const src = readFileSync(path.join(DESKTOP_SRC, "lib/composerKeys.ts"), "utf8");
    const roIdx = src.indexOf("const ro = new ResizeObserver(() => {");
    assert.ok(roIdx >= 0, "composerKeys must keep ResizeObserver on textarea");
    const block = src.slice(roIdx, roIdx + 700);
    assert.match(block, /requestAnimationFrame/, "composerKeys ResizeObserver must schedule resize via rAF");
    assert.match(block, /cancelAnimationFrame/, "composerKeys ResizeObserver must cancel pending rAF on disconnect");
  });

  it("StatusQuotaStrip and AgentUsageCard schedule ResizeObserver measurements via requestAnimationFrame", () => {
    const stripSrc = readFileSync(path.join(DESKTOP_SRC, "components/StatusQuotaStrip.tsx"), "utf8");
    const stripRoIdx = stripSrc.lastIndexOf("new ResizeObserver(");
    assert.ok(stripRoIdx >= 0);
    assert.match(stripSrc.slice(Math.max(0, stripRoIdx - 360), stripRoIdx + 240), /requestAnimationFrame/);
    assert.match(stripSrc.slice(Math.max(0, stripRoIdx - 360), stripRoIdx + 240), /cancelAnimationFrame/);

    const cardSrc = readFileSync(path.join(DESKTOP_SRC, "components/AgentUsageCard.tsx"), "utf8");
    const cardRoIdx = cardSrc.indexOf("new ResizeObserver(");
    assert.ok(cardRoIdx >= 0);
    assert.match(cardSrc.slice(Math.max(0, cardRoIdx - 950), cardRoIdx + 450), /requestAnimationFrame/);
    assert.match(cardSrc.slice(Math.max(0, cardRoIdx - 950), cardRoIdx + 450), /cancelAnimationFrame/);
  });
});
