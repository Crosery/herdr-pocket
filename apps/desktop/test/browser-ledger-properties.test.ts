import assert from "node:assert/strict";
import test from "node:test";
import { seeded } from "../../../tests/_seed.ts";
import { guestPointToStagePoint, stagePointToGuestPoint } from "../src/lib/portalStageCoords.ts";
import { analyzePreviewPixels } from "../src/lib/browserPreviewGuard.ts";
import {
  buildBrowserTabBadgeItems,
  resolveActiveBrowserPages,
  countBrowserTopbarSummary,
} from "../src/lib/browserTabBadges.ts";
import { selectLocalAiBrowserMode } from "../src/lib/browserMediaCompat.ts";
import {
  openFindInPage,
  createFindInPageState,
  setFindQuery,
  commitDebouncedFindQuery,
  applyFindInPageResult,
} from "../src/lib/browserUx.ts";
import { computeCanvasDimensions } from "../src/lib/browserMarkup.ts";
import { listGroup } from "../src/shell/agentInfo.ts";
import type { Agent, Device } from "@herdr-pocket/protocol";

test("annotated point survives a panned, zoomed contain-fit round trip; screenshot export obeys the pixel budget", () => {
  const pick = seeded(302);
  for (let i = 0; i < 700; i++) {
    const m = {
      stageWidth: 80 + pick(1200),
      stageHeight: 80 + pick(1500),
      contentWidth: 320 + pick(1800),
      contentHeight: 320 + pick(1800),
      zoom: (1 + pick(100)) / 32,
      panX: pick(401) - 200,
      panY: pick(401) - 200,
    };
    const x = 1 + pick(m.contentWidth - 2),
      y = 1 + pick(m.contentHeight - 2);
    const stage = guestPointToStagePoint(x, y, m),
      guest = stagePointToGuestPoint(stage.x, stage.y, m);
    assert.ok(guest.inside && Math.abs(guest.x - x) < 1e-7 && Math.abs(guest.y - y) < 1e-7);
    const cap = 10000 + pick(500000),
      canvas = computeCanvasDimensions(m.contentWidth, m.contentHeight, m.zoom, cap);
    assert.ok(canvas.width * canvas.height <= cap && canvas.width > 0 && canvas.height > 0);
  }
});

test("solid-color previews never replace the placeholder, regardless of hue; high variation survives", () => {
  const pick = seeded(804);
  for (let i = 0; i < 220; i++) {
    const w = 32 + pick(24),
      h = 24 + pick(12),
      pixels = new Uint8Array(w * h * 4),
      rgb = [pick(256), pick(256), pick(256), 255];
    for (let j = 0; j < pixels.length; j += 4) pixels.set(rgb, j);
    assert.equal(analyzePreviewPixels(pixels, w, h).valid, false);
    for (let j = 0; j < pixels.length; j += 8) pixels[j] = rgb[0]! ^ 128;
    assert.equal(analyzePreviewPixels(pixels, w, h).valid, true);
  }
});

test("live popup focus beats stale snapshots; visible and overflow tabs partition the list; duplicate views never inflate space counts", () => {
  const pick = seeded(208);
  for (let i = 0; i < 550; i++) {
    const n = 1 + pick(60),
      active = pick(n),
      cap = 1 + pick(10);
    const pages = Array.from({ length: n }, (_, j) => ({ label: `page-${j}`, active: j === 0 }));
    const live = resolveActiveBrowserPages({
      portalPages: pages,
      portalActiveLabel: pages[active]!.label,
      spacePages: [{ label: "stale", active: true }],
    });
    const badges = buildBrowserTabBadgeItems(live.pages, cap);
    assert.equal(live.activePage?.label, pages[active]!.label);
    assert.equal(badges.activeIndex, active + 1);
    assert.equal(badges.visible.length, Math.min(cap, n));
    assert.equal(badges.overflowCount, n - badges.visible.length);
    const ids = Array.from({ length: n }, () => `space-${pick(10)}`);
    const tabs = ids.map((id) => ({ kind: "ai-browser", hostId: "host", spaceId: id }));
    assert.equal(
      countBrowserTopbarSummary([], { host: ids.map((id) => ({ id })) }, [], tabs).totalSpaces,
      new Set(ids).size
    );
  }
});

test("find ignores stale guest/request results; codec-less CEF is never selected for a local video", () => {
  const pick = seeded(936);
  for (let i = 0; i < 400; i++) {
    const request = pick(32000),
      generation = pick(2000),
      n = pick(10);
    const s = commitDebouncedFindQuery(
      setFindQuery(openFindInPage(createFindInPageState(generation)), `find-${i}`),
      request
    );
    for (const [r, g] of [
      [request + 1, generation],
      [request, generation + 1],
    ]) {
      assert.equal(
        applyFindInPageResult(s, { requestId: r!, guestGeneration: g!, activeMatch: 1, totalMatches: n }),
        s
      );
    }
    const hostd = Boolean(pick(2)),
      codecs = Boolean(pick(2)),
      ready = Boolean(pick(2));
    const result = selectLocalAiBrowserMode({
      cefReady: ready,
      cefProprietaryCodecs: codecs,
      hostdEnabled: hostd,
      url: `https://pocket.example.com/video-${i}.mp4?x=${i}`,
    });
    assert.equal(result, ready && codecs ? "cef" : hostd ? "hostd-cdp" : "native-webview-recommended");
  }
});

test("offline and blocked parents keep priority over any positive child activity count", () => {
  const pick = seeded(427);
  for (let i = 0; i < 350; i++) {
    const online = Boolean(pick(2)),
      status = (["idle", "blocked", "done", "working"] as const)[pick(4)]!,
      n = pick(33);
    const a: Agent = {
      key: "host/hc:t",
      deviceId: "host",
      localId: "t",
      source: "hc",
      harness: "example",
      title: "test",
      status,
      ...(status === "blocked" ? { interaction: { kind: "permission", source: "terminal", prompt: "Allow action?" } } : {}),
      isShell: false,
      subagentsWorking: n,
      updatedAt: 0,
    };
    const d: Device = { id: "host", kind: "host", name: "example", online, createdAt: 0, lastSeenAt: 0 };
    assert.equal(
      listGroup(a, { host: d }),
      !online ? "offline" : status === "blocked" ? "blocked" : n ? "working" : status
    );
  }
});

test("cookie privacy, remote-host isolation, and the automatic-import switch short-circuit before touching any backend", async () => {
  const { createAutoCookieSyncController } = await import("../src/lib/autoCookieSync.ts");
  const pick = seeded(591);
  for (let i = 0; i < 400; i++) {
    const remote = !!pick(2),
      off = !!pick(2),
      auto = !!pick(2),
      trigger = (["startup", "space-open", "first-panel", "manual", "focus"] as const)[pick(5)]!;
    let lookups = 0,
      imports = 0;
    const ctrl = createAutoCookieSyncController({
      backend: {
        async getSourceFingerprint() {
          lookups++;
          return null;
        },
        async runAutoSync() {
          imports++;
          throw Error("unreachable");
        },
      },
      now: () => 10000,
      storage: null,
      getConfig: () => ({ cookieImport: off ? "off" : "ask", autoImportCookies: auto, autoImportSource: "auto" }),
    });
    const outcome = await ctrl.syncTarget({
      target: (["native", "cef", "cdp"] as const)[pick(3)]!,
      spaceId: `space-${i}`,
      isLocalHost: !remote,
      trigger,
      force: !!pick(2),
      interactive: !!pick(2),
    });
    const blocked = remote || off || (!auto && trigger !== "manual");
    assert.equal(outcome.status, remote ? "remote_skipped" : blocked ? "disabled" : "no_source");
    assert.equal(lookups, blocked ? 0 : 1);
    assert.equal(imports, 0);
  }
});
