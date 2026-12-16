import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isWindowDragTarget } from "../src/lib/windowDrag.ts";

const shellWorkSrc = readFileSync(new URL("../src/shell/ShellWork.tsx", import.meta.url), "utf8");
const shellCssSrc = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");

function makeNode(tagName: string, attrs: Record<string, string | null> = {}) {
  return {
    tagName,
    hasAttribute: (k: string) => Object.prototype.hasOwnProperty.call(attrs, k) && attrs[k] !== null,
    getAttribute: (k: string) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
  };
}

function extractTabChipReturnBlock(): string {
  const start = shellWorkSrc.indexOf("const TabChip = memo(function TabChip(");
  assert.ok(start >= 0, "TabChip component must exist in ShellWork.tsx");
  const end = shellWorkSrc.indexOf("function Popup(", start);
  assert.ok(end > start, "TabChip end boundary must exist");
  return shellWorkSrc.slice(start, end);
}

test("REPRO-TAB-CLICK-01: TabChip activates tab on primary mousedown/pointerdown so micro-drag on draggable tab cannot swallow switch", () => {
  const tabChip = extractTabChipReturnBlock();
  // .v3-tab has draggable={!isRenaming} + -webkit-user-drag: element.
  // On macOS WKWebView, a 1-3px pointer move between mousedown and mouseup fires dragstart
  // and suppresses DOM `click` completely. Switching ONLY in onClick makes micro-dragged clicks silently fail.
  const rootStart = tabChip.indexOf("return (\n    <div");
  const rootEnd = tabChip.indexOf("onDrop={(e) => onDropTab(e, index)}", rootStart);
  const tabRootOpeningTag = rootStart >= 0 && rootEnd > rootStart ? tabChip.slice(rootStart, rootEnd) : "";
  assert.ok(tabRootOpeningTag.length > 0, "TabChip root .v3-tab element must be present");

  const hasPointerOrMouseDownActivation =
    /on(?:Mouse|Pointer)Down=\{\(e\)\s*=>\s*\{[\s\S]*?setActiveTab\(tab\.id[\s\S]*?\}\}/.test(tabRootOpeningTag);
  assert.equal(
    hasPointerOrMouseDownActivation,
    true,
    "TabChip root .v3-tab must activate tab on primary mousedown/pointerdown (ignoring .v3-tab-x) so micro-drag does not swallow tab switching",
  );
});

test("REPRO-TAB-CLICK-02: clicking top/bottom edge or inter-tab gap inside role=tablist (.v3-tab-scroll) must NOT trigger native window drag", () => {
  // .v3-tabs has height: 42px and data-tauri-drag-region="deep", while .v3-tab is only 29px tall.
  // Clicking the 6.5px strip above/below a tab or the 4px gap between tabs hits .v3-tab-scroll[role="tablist"]
  // inside .v3-tabs[data-tauri-drag-region="deep"].
  const tabScroll = makeNode("DIV", { class: "v3-tab-scroll", role: "tablist" });
  const tabsBar = makeNode("DIV", { class: "v3-tabs", "data-tauri-drag-region": "deep" });

  // Runtime check against actual isWindowDragTarget() in windowDrag.ts:
  // If .v3-tab-scroll lacks data-tauri-drag-region="false" AND "tablist" is not an interactive role,
  // windowDrag.ts intercepts mousedown, calls stopImmediatePropagation() + windowStartDragging(), and eats the click.
  const scrollStart = shellWorkSrc.indexOf('className="v3-tab-scroll"');
  assert.ok(scrollStart >= 0, ".v3-tab-scroll must exist in ShellWork.tsx");
  const openStart = shellWorkSrc.lastIndexOf("<div", scrollStart);
  const openEnd = shellWorkSrc.indexOf(">", scrollStart);
  const tabScrollTag = shellWorkSrc.slice(openStart, openEnd + 1);
  const hasExplicitNoDragOnTabScroll = /data-tauri-drag-region="false"/.test(tabScrollTag);
  const pathTarget = hasExplicitNoDragOnTabScroll
    ? makeNode("DIV", { class: "v3-tab-scroll", role: "tablist", "data-tauri-drag-region": "false" })
    : tabScroll;

  assert.equal(
    isWindowDragTarget([pathTarget, tabsBar]),
    false,
    "Clicking inside .v3-tab-scroll (around/between tabs) must not be hijacked as a native window drag",
  );
});

test("REPRO-TAB-CLICK-03: .v3-tab hit height fills the interactive tab strip cleanly and logs swallowed/pointerdown tab activation telemetry", () => {
  const tabRule = shellCssSrc.match(/^\.v3-tab\s*\{([^}]*)\}/m)?.[1] ?? "";
  const tabHeightPx = Number(tabRule.match(/\bheight:\s*(\d+)px/)?.[1] ?? 0);
  const barRule = shellCssSrc.match(/^\.v3-tabs\s*\{([^}]*)\}/m)?.[1] ?? "";
  const barHeightPx = Number(barRule.match(/\bheight:\s*(\d+)px/)?.[1] ?? 0);

  // Verify the tab vertical dead zone isn't a huge 13px drag trap (42px bar vs 29px tab)
  assert.ok(
    barHeightPx - tabHeightPx <= 6,
    `Vertical dead strip around .v3-tab is ${barHeightPx - tabHeightPx}px (bar=${barHeightPx}px, tab=${tabHeightPx}px); should be <= 6px or shielded from window drag`,
  );

  // Verify telemetry records tab switch with explicit click/mousedown trigger or drag-suppressed diagnostic
  const tabChip = extractTabChipReturnBlock();
  assert.match(
    tabChip,
    /ui\.tab\.(?:press|mousedown|drag_suppressed)|setActiveTab\(tab\.id,\s*\{\s*trigger:\s*"click"\s*\}\)/,
    "TabChip should emit explicit tab click/press telemetry so dropped clicks are observable in desktop logs",
  );
});
