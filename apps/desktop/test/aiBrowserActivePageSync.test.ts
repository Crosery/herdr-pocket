/**
 * Failing-First Desktop AI Browser Active Page Resolution & Color Scheme Sync Guard Tests (`B-POP-05`).
 *
 * Verifies pure helpers used by `AiBrowserTabPane.tsx`:
 *   - `resolveActiveBrowserPages`: live `portalItem.aiBrowserPages` & `aiBrowserPageLabel`
 *     MUST take priority over stale polled `space.pages` (preventing stale `p1` targeting
 *     the instant a `target="_blank"` popup `p2` opens).
 *   - `shouldDispatchSiteColorSchemeSync`: default `"match"` scheme fires ZERO redundant
 *     `browser.act` (`cdp` + `eval`) calls unless reverting an explicit non-`"match"` override,
 *     and repeated triggers for the same `(page, url, scheme, navSeq)` are deduplicated.
 *
 * Run standalone:
 *   node --import ./apps/desktop/test/_loader.mjs --test apps/desktop/test/aiBrowserActivePageSync.test.ts
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as tabBadges from "../src/lib/browserTabBadges.ts";

const resolveActiveBrowserPages = (tabBadges as Record<string, unknown>).resolveActiveBrowserPages as
  | ((input: {
      portalPages?: ReadonlyArray<{ label?: string; title?: string; url?: string; active?: boolean }>;
      portalActiveLabel?: string | null;
      spacePages?: ReadonlyArray<{ label: string; title: string; url: string; active: boolean }>;
      cachedPages?: ReadonlyArray<{ label: string; title: string; url: string; active: boolean }>;
    }) => {
      pages: Array<{ label: string; title: string; url: string; active: boolean }>;
      activePage: { label: string; title: string; url: string; active: boolean } | null;
    })
  | undefined;

const shouldDispatchSiteColorSchemeSync = (tabBadges as Record<string, unknown>).shouldDispatchSiteColorSchemeSync as
  | ((input: {
      scheme: "match" | "light" | "dark";
      pageLabel: string;
      url: string;
      navSeq: number;
      hadOverride: boolean;
      lastDispatchedKey: string;
    }) => {
      shouldDispatch: boolean;
      nextHadOverride: boolean;
      nextDispatchedKey: string;
    })
  | undefined;

describe("Desktop AI Browser active page & color scheme sync guards (B-POP-05)", () => {
  test("B-POP-05a: live portalItem.aiBrowserPages + aiBrowserPageLabel wins over stale polled space.pages", () => {
    assert.equal(typeof resolveActiveBrowserPages, "function", "resolveActiveBrowserPages must be exported");

    // Stale browser.status snapshot only knows p1 (Bilibili homepage),
    // while live portal_event already pushed [p1(false), p2(true)] for clicked video popup.
    const resolved = resolveActiveBrowserPages!({
      portalPages: [
        { label: "p1", title: "哔哩哔哩首页", url: "https://www.bilibili.com/", active: false },
        { label: "p2", title: "视频页_bilibili", url: "https://www.bilibili.com/video/BV1xi1rzoEWt/", active: true },
      ],
      portalActiveLabel: "p2",
      spacePages: [
        { label: "p1", title: "哔哩哔哩首页", url: "https://www.bilibili.com/", active: true },
      ],
    });

    assert.equal(resolved.pages.length, 2);
    assert.equal(resolved.activePage?.label, "p2", "activePage MUST resolve to live p2, never stale p1");
    assert.equal(resolved.activePage?.url, "https://www.bilibili.com/video/BV1xi1rzoEWt/");
  });

  test("B-POP-05a-2: portalActiveLabel overrides stale active flag even when portalPages is empty", () => {
    assert.equal(typeof resolveActiveBrowserPages, "function", "resolveActiveBrowserPages must be exported");

    const resolved = resolveActiveBrowserPages!({
      portalPages: [],
      portalActiveLabel: "p2",
      spacePages: [
        { label: "p1", title: "首页", url: "https://www.bilibili.com/", active: true },
        { label: "p2", title: "视频", url: "https://www.bilibili.com/video/BV1/", active: false },
      ],
    });

    assert.equal(resolved.activePage?.label, "p2");
    assert.equal(resolved.pages.find((p) => p.label === "p2")?.active, true);
    assert.equal(resolved.pages.find((p) => p.label === "p1")?.active, false);
  });

  test("B-POP-05b: default 'match' scheme dispatches 0 redundant browser.act RPCs unless reverting a previous override", () => {
    assert.equal(typeof shouldDispatchSiteColorSchemeSync, "function", "shouldDispatchSiteColorSchemeSync must be exported");

    // 1. Default 'match' on initial load or URL navigation -> ZERO RPCs!
    const step1 = shouldDispatchSiteColorSchemeSync!({
      scheme: "match",
      pageLabel: "p1",
      url: "https://www.bilibili.com/",
      navSeq: 0,
      hadOverride: false,
      lastDispatchedKey: "",
    });
    assert.equal(step1.shouldDispatch, false);
    assert.equal(step1.nextHadOverride, false);

    // 2. Popup p2 opens still on default 'match' -> STILL ZERO RPCs!
    const step2 = shouldDispatchSiteColorSchemeSync!({
      scheme: "match",
      pageLabel: "p2",
      url: "https://www.bilibili.com/video/BV1/",
      navSeq: 0,
      hadOverride: step1.nextHadOverride,
      lastDispatchedKey: step1.nextDispatchedKey,
    });
    assert.equal(step2.shouldDispatch, false);

    // 3. User explicitly switches site color scheme to 'dark' -> MUST dispatch once
    const step3 = shouldDispatchSiteColorSchemeSync!({
      scheme: "dark",
      pageLabel: "p2",
      url: "https://www.bilibili.com/video/BV1/",
      navSeq: 0,
      hadOverride: false,
      lastDispatchedKey: "",
    });
    assert.equal(step3.shouldDispatch, true);
    assert.equal(step3.nextHadOverride, true);

    // 4. Duplicate render with identical (page, url, scheme, navSeq) -> deduplicated (false)
    const step4 = shouldDispatchSiteColorSchemeSync!({
      scheme: "dark",
      pageLabel: "p2",
      url: "https://www.bilibili.com/video/BV1/",
      navSeq: 0,
      hadOverride: step3.nextHadOverride,
      lastDispatchedKey: step3.nextDispatchedKey,
    });
    assert.equal(step4.shouldDispatch, false);

    // 5. User reverts from 'dark' back to 'match' -> MUST dispatch once to clear override, then stop
    const step5 = shouldDispatchSiteColorSchemeSync!({
      scheme: "match",
      pageLabel: "p2",
      url: "https://www.bilibili.com/video/BV1/",
      navSeq: 0,
      hadOverride: step4.nextHadOverride,
      lastDispatchedKey: step4.nextDispatchedKey,
    });
    assert.equal(step5.shouldDispatch, true);
    assert.equal(step5.nextHadOverride, false);

    // 6. Subsequent navigation while still 'match' -> ZERO RPCs again
    const step6 = shouldDispatchSiteColorSchemeSync!({
      scheme: "match",
      pageLabel: "p3",
      url: "https://www.bilibili.com/video/BV2/",
      navSeq: 0,
      hadOverride: step5.nextHadOverride,
      lastDispatchedKey: step5.nextDispatchedKey,
    });
    assert.equal(step6.shouldDispatch, false);
  });
});
