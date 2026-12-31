import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import {
  BUMP_REDUCED_MOTION_SETTLE_MS,
  BUMP_STAGE_APPROACH_MS,
  BUMP_STAGE_GLOW_END_MS,
  BUMP_STAGE_SETTLE_END_MS,
  PartnerBumpTimelineController,
  resolvePartnerBumpPhaseMeta,
  type PartnerBumpPhase,
} from "../src/lib/partnerPhoneBumpModel.ts";

const EMOJI_RE = /\p{Extended_Pictographic}/u;
// Dynamically constructed so the test file itself never embeds external brand literals.
const FORBIDDEN_EXTERNAL_RE = new RegExp(
  `\\b(?:${"App"}${"le"}|${"iPh"}${"one"}|${"Air"}${"Drop"}|${"Name"}${"Drop"}|${"Al"}${"ma"}|${"Or"}${"ca"})\\b`,
  "i",
);

describe("Desktop b32 partner phone bump stage (near-field dual-phone animation)", () => {
  test("1. PartnerBumpTimelineController walks all 3 GPU stages with exact timing, supports rapid replay without ghosting, and obeys reduced motion", () => {
    let now = 0;
    let nextHandle = 1;
    const timers = new Map<number, { fn: () => void; at: number }>();
    const setTimer = (fn: () => void, ms: number) => {
      const id = nextHandle++;
      timers.set(id, { fn, at: now + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const clearTimer = (handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle as unknown as number);
    };
    const advanceTo = (targetMs: number) => {
      now = targetMs;
      while (true) {
        const ready = [...timers.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at);
        if (ready.length === 0) break;
        const [id, item] = ready[0]!;
        timers.delete(id);
        item.fn();
      }
    };

    const log: Array<{ phase: PartnerBumpPhase; runId: number; at: number }> = [];
    let reduced = false;
    const ctrl = new PartnerBumpTimelineController({
      reducedMotion: () => reduced,
      setTimer,
      clearTimer,
      onPhaseChange: (phase, runId) => log.push({ phase, runId, at: now }),
    });

    // Normal 3-stage run: approaching (0ms) -> kiss_glow (260ms) -> card_transfer (680ms) -> connected (1050ms).
    const r1 = ctrl.trigger();
    assert.equal(r1, 1);
    assert.equal(ctrl.currentPhase, "approaching");
    assert.equal(ctrl.pendingTimerCount, 3);

    advanceTo(BUMP_STAGE_APPROACH_MS - 1);
    assert.equal(ctrl.currentPhase, "approaching");

    advanceTo(BUMP_STAGE_APPROACH_MS);
    assert.equal(ctrl.currentPhase, "kiss_glow");

    advanceTo(BUMP_STAGE_GLOW_END_MS);
    assert.equal(ctrl.currentPhase, "card_transfer");

    advanceTo(BUMP_STAGE_SETTLE_END_MS);
    assert.equal(ctrl.currentPhase, "connected");
    assert.equal(ctrl.pendingTimerCount, 0);

    // Rapid double-click mid-animation cleanly cancels prior run timers (zero ghost transitions).
    now = 2_000;
    const r2 = ctrl.trigger();
    advanceTo(2_100);
    const r3 = ctrl.trigger();
    assert.equal(r3, r2 + 1);
    assert.equal(ctrl.currentPhase, "approaching");
    assert.equal(ctrl.pendingTimerCount, 3);

    const run2AfterCancel = log.filter((e) => e.runId === r2 && e.at > 2_100);
    advanceTo(2_100 + BUMP_STAGE_SETTLE_END_MS);
    assert.equal(run2AfterCancel.length, 0);
    assert.equal(log.filter((e) => e.runId === r2).length, 1, "cancelled run r2 must never fire stale stages");
    assert.deepEqual(
      log.filter((e) => e.runId === r3).map((e) => e.phase),
      ["approaching", "kiss_glow", "card_transfer", "connected"],
    );

    // Reduced-motion path skips approach/kiss_glow motion and settles calmly in 120ms.
    reduced = true;
    now = 5_000;
    const r4 = ctrl.trigger();
    assert.equal(ctrl.currentPhase, "card_transfer");
    advanceTo(5_000 + BUMP_REDUCED_MOTION_SETTLE_MS);
    assert.equal(ctrl.currentPhase, "connected");
    assert.deepEqual(
      log.filter((e) => e.runId === r4).map((e) => e.phase),
      ["card_transfer", "connected"],
    );

    // Reset + dispose leaves 0 pending timers.
    ctrl.reset();
    assert.equal(ctrl.currentPhase, "idle");
    ctrl.trigger();
    ctrl.dispose();
    assert.equal(ctrl.pendingTimerCount, 0);
    assert.equal(timers.size, 0);
  });

  test("2. Phase copy stays concise, zero-emoji, and 100% free of external brand names", () => {
    const phases: PartnerBumpPhase[] = ["idle", "approaching", "kiss_glow", "card_transfer", "connected"];
    for (const phase of phases) {
      for (const hasInvite of [false, true]) {
        const meta = resolvePartnerBumpPhaseMeta({ phase, hasInvite, peerName: "林小溪" });
        const combined = `${meta.statusLabel} ${meta.actionLabel} ${meta.peerBadgeText}`;
        assert.ok(meta.statusLabel.length > 0);
        assert.equal(EMOJI_RE.test(combined), false, `zero emoji in phase=${phase}`);
        assert.equal(FORBIDDEN_EXTERNAL_RE.test(combined), false, `zero external brand in phase=${phase}`);
      }
    }
  });

  const browserEntry = String.raw`
import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { PartnerPhoneBumpStage } from "/src/components/PartnerPhoneBumpStage.tsx";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/partner-phone-bump.css";

const root = createRoot(document.getElementById("test"));
window.__bumpReplays = 0;

function DemoHost({ narrow }) {
  const [trigger, setTrigger] = useState(null);
  return h(
    "div",
    {
      style: {
        width: narrow ? 320 : 480,
        margin: "20px auto",
        padding: 12,
        background: "var(--page)",
      },
    },
    h(PartnerPhoneBumpStage, {
      selfName: "小羊助理",
      peerName: "林小溪",
      hasInvite: true,
      compact: narrow,
      triggerKey: trigger,
      onReplay: () => {
        window.__bumpReplays += 1;
      },
    }),
    h(
      "button",
      {
        type: "button",
        "data-testid": "trigger-invite-bump-btn",
        style: { marginTop: 10 },
        onClick: () => setTrigger((n) => (n ?? 0) + 1),
      },
      "发送伙伴邀请",
    ),
  );
}

let mountSeq = 0;
window.mountBumpScene = (narrow) => {
  window.__bumpReplays = 0;
  flushSync(() => root.render(h(DemoHost, { key: ++mountSeq, narrow: Boolean(narrow) })));
};
window.run = () => window.mountBumpScene(false);
`;

  test("3. real Headless Chromium Light + Dark (wide & narrow): 0 clipping, 0 occlusion, 0 emoji, 0 external brands, interactive phase transitions", async (t) => {
    await runRendererProbe(
      t,
      {
        entry: browserEntry,
        entries: ["src/components/PartnerPhoneBumpStage.tsx"],
      },
      async (page) => {
        for (const vp of [
          { w: 1280, h: 820, narrow: false, label: "wide" },
          { w: 390, h: 720, narrow: true, label: "narrow" },
        ]) {
          await page.setViewport(vp.w, vp.h);
          for (const theme of ["light", "dark"] as const) {
            const ctx = `${vp.label}/${theme}`;
            await page.evalJson(`document.documentElement.dataset.theme = "${theme}"`);
            await page.evalJson(`mountBumpScene(${vp.narrow ? "true" : "false"})`);
            await page.waitFor(`Boolean(document.querySelector('[data-testid="partner-phone-bump-stage"]'))`);

            // Check geometry: both phone models, stage container, and all buttons strictly inside viewport & unoccluded.
            const geom = await page.evalJson(`(() => {
              const stage = document.querySelector('[data-testid="partner-phone-bump-stage"]');
              const selfPhone = document.querySelector('[data-testid="partner-bump-phone-self"]');
              const peerPhone = document.querySelector('[data-testid="partner-bump-phone-peer"]');
              const sr = stage.getBoundingClientRect();
              const checkBox = (el, name) => {
                const r = el.getBoundingClientRect();
                return r.width <= 0 || r.height <= 0 || r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > innerHeight ? name : null;
              };
              const clipped = [
                checkBox(stage, 'stage'),
                checkBox(selfPhone, 'selfPhone'),
                checkBox(peerPhone, 'peerPhone'),
              ].filter(Boolean);
              const occluded = [];
              for (const b of document.querySelectorAll('button')) {
                const r = b.getBoundingClientRect();
                if (r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > innerHeight) clipped.push(b.getAttribute('data-testid') || 'btn');
                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                if (!hit || (!b.contains(hit) && !hit.contains(b))) occluded.push(b.getAttribute('data-testid') || 'btn');
              }
              const gradientViolations = [];
              for (const el of [stage, ...stage.querySelectorAll('*')]) {
                const bg = getComputedStyle(el).backgroundImage || '';
                if (/linear-gradient|conic-gradient/i.test(bg)) gradientViolations.push(el.className || el.tagName);
              }
              return {
                phase: stage.getAttribute('data-phase'),
                stageWidth: sr.width,
                clipped,
                occluded,
                gradientViolations,
                text: document.body.textContent || "",
              };
            })()`);

            assert.equal(geom.phase, "idle", `${ctx}: starts in calm idle state`);
            assert.deepEqual(geom.clipped, [], `${ctx}: zero viewport clipping`);
            assert.deepEqual(geom.occluded, [], `${ctx}: zero button occlusion`);
            assert.deepEqual(geom.gradientViolations, [], `${ctx}: zero linear/conic gradient violations`);
            assert.equal(EMOJI_RE.test(geom.text), false, `${ctx}: zero emoji`);
            assert.equal(FORBIDDEN_EXTERNAL_RE.test(geom.text), false, `${ctx}: zero external brand wording`);

            // Click replay button -> enters approaching immediately and settles into connected within 1.4s.
            await page.evalJson(`document.querySelector('[data-testid="partner-bump-replay-btn"]').click()`);
            const midPhase = await page.evalJson(`document.querySelector('[data-testid="partner-phone-bump-stage"]').getAttribute('data-phase')`);
            assert.ok(
              midPhase === "approaching" || midPhase === "kiss_glow" || midPhase === "card_transfer",
              `${ctx}: clicking replay starts animation (got ${midPhase})`,
            );
            assert.equal(await page.evalJson(`window.__bumpReplays`), 1);

            await page.waitFor(
              `document.querySelector('[data-testid="partner-phone-bump-stage"]')?.getAttribute('data-phase') === "connected"`,
            );
            const connectedText = await page.evalJson(
              `document.querySelector('[data-testid="partner-bump-status"]')?.textContent?.trim() || ""`,
            );
            assert.match(connectedText, /已与 林小溪 牵手连接/, `${ctx}: settles into connected copy`);

            // External invite trigger prop cleanly restarts a fresh run with incremented runId.
            const prevRunId = Number(
              await page.evalJson(`document.querySelector('[data-testid="partner-phone-bump-stage"]').getAttribute('data-run-id')`),
            );
            await page.evalJson(`document.querySelector('[data-testid="trigger-invite-bump-btn"]').click()`);
            const nextRunId = Number(
              await page.evalJson(`document.querySelector('[data-testid="partner-phone-bump-stage"]').getAttribute('data-run-id')`),
            );
            assert.ok(nextRunId > prevRunId, `${ctx}: invite trigger starts fresh run`);
            await page.waitFor(
              `document.querySelector('[data-testid="partner-phone-bump-stage"]')?.getAttribute('data-phase') === "connected"`,
            );
          }
        }
      },
    );
  });
});
