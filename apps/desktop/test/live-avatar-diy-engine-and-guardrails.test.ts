import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { afterEach, describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { createDefaultLiveAvatarRig } from "@herdr-pocket/protocol";
import {
  DEFAULT_ASSISTANT_AVATAR_ID,
  assistantAvatarStore,
  isLiveAvatarActive,
  resolveEffectiveAvatarId,
  resolveSidebarAssistantAvatarSrc,
  setAssistantAvatarId,
  setLiveAvatarDiyEnabled,
  setLiveAvatarRig,
} from "../src/lib/assistantAvatarStore.ts";
import { deformLayerMeshVertices, evaluateLiveAvatarPose } from "../src/lib/liveAvatar/deform.ts";
import {
  MAX_LIVE_AVATAR_UPLOAD_BYTES,
  isSafeRasterImageDataUrl,
  removeSolidEdgeBackground,
  splitUploadedImageDataUrl,
  validateLiveAvatarUploadFile,
} from "../src/lib/liveAvatar/localSplitter.ts";
import { buildLayerMesh } from "../src/lib/liveAvatar/mesh.ts";
import {
  createLiveAvatarPhysicsState,
  stepLiveAvatarPhysics,
  triggerLiveAvatarTapHop,
} from "../src/lib/liveAvatar/physics.ts";
import {
  LIVE_AVATAR_PRESET_LIST,
  resolveLiveAvatarPresetManifest,
} from "../src/lib/liveAvatar/presets.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { AssistantAvatarChooser } = await import("../src/components/AssistantAvatarChooser.tsx");

const DESKTOP_ROOT = resolve(new URL("..", import.meta.url).pathname);
const PUBLIC_ASSETS = resolve(DESKTOP_ROOT, "public/assets");

// Exact baseline SHA-256 digests of the 6 pure-#FFFFFF matted official companion avatars.
const IMMUTABLE_SIX_COMPANION_SHA256: Readonly<Record<string, string>> = {
  "companions/color-xiaoyang/default.webp":
    "152f78f05952c36ebfd02e6dbe34d86eee2a6f587cdeb8885ca18128775e700c",
  "avatars/xiaoyang-night.webp":
    "7325701304b51246c5ea229e60f1baada4e15209b37dbede68e8b2111fa1c258",
  "avatars/kuro-cat.webp":
    "2c762beff84ef41f0efcfdf678a16dd6dca709ffda73f82f72b9fe422abb77a2",
  "avatars/shiba-dev.webp":
    "89811f09b0155b427be4623c5ee9592d04227e01feb8695f7a38430be695794c",
  "avatars/fox-architect.webp":
    "5685f1386a629f5841b13bc1ac77fa1e60d2fdf2bb51c147a950b29f28a4f35a",
  "avatars/panda-ops.webp":
    "fcb3760144121d6bbd124ba9a23e3f2a01ae23ea0f7a8614a307538025c3313e",
};

const MAX_PRESET_BUNDLE_BYTES = 320 * 1024;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Experimental Live Avatar DIY Studio — immutability, zero-footprint & 2.5D physics PBT", () => {
  afterEach(() => {
    setLiveAvatarDiyEnabled(false, { fromRemote: true });
    setLiveAvatarRig(null, { fromRemote: true });
    setAssistantAvatarId(DEFAULT_ASSISTANT_AVATAR_ID, { fromRemote: true });
  });

  test("existing 6 companion avatars remain byte-for-byte untouched (SHA-256 immutability gate)", () => {
    for (const [rel, expectedHash] of Object.entries(IMMUTABLE_SIX_COMPANION_SHA256)) {
      const full = resolve(PUBLIC_ASSETS, rel);
      assert.equal(existsSync(full), true, `existing companion asset missing: ${rel}`);
      const actual = createHash("sha256").update(readFileSync(full)).digest("hex");
      assert.equal(actual, expectedHash, `existing companion asset modified: ${rel}`);
    }
    assert.equal(DEFAULT_ASSISTANT_AVATAR_ID, "xiaoyang-color");
  });

  test("all 3 pure-white multi-layer presets exist on disk within <= 320 KB budget each", () => {
    assert.equal(LIVE_AVATAR_PRESET_LIST.length, 3);
    for (const preset of LIVE_AVATAR_PRESET_LIST) {
      const seen = new Set<string>();
      let presetBytes = 0;

      const previewPath = resolve(PUBLIC_ASSETS, preset.previewAsset);
      assert.equal(existsSync(previewPath), true, `missing preview asset: ${preset.previewAsset}`);
      presetBytes += statSync(previewPath).size;
      seen.add(preset.previewAsset);

      for (const layer of preset.layers) {
        const layerPath = resolve(PUBLIC_ASSETS, layer.asset);
        assert.equal(existsSync(layerPath), true, `missing layer asset: ${layer.asset}`);
        if (!seen.has(layer.asset) && layer.asset.startsWith(`live-rigs/${preset.id}/`)) {
          seen.add(layer.asset);
          presetBytes += statSync(layerPath).size;
        }
        assert.ok(layer.rect[2] > 0 && layer.rect[3] > 0, `invalid rect for ${layer.id}`);
      }

      assert.ok(
        presetBytes <= MAX_PRESET_BUNDLE_BYTES,
        `${preset.id} bundle (${Math.round(presetBytes / 1024)} KB) exceeds 320 KB limit`,
      );
    }
  });

  test("default OFF has zero UI/WebGL footprint and toggling OFF cleanly falls back to preserved static avatar", () => {
    assert.equal(assistantAvatarStore.get().liveAvatarDiyEnabled, false);

    // User picks kuro-cat first
    setAssistantAvatarId("kuro-cat", { fromRemote: true });
    assert.equal(assistantAvatarStore.get().lastBuiltInAvatarId, "kuro-cat");

    // SSR render with flag OFF -> ZERO live-avatar markup, ZERO <canvas>
    const htmlOff = renderToStaticMarkup(
      createElement(AssistantAvatarChooser, { variant: "stage", assistantName: "小羊" }),
    );
    assert.equal(htmlOff.includes("live-avatar-stage"), false);
    assert.equal(htmlOff.includes("<canvas"), false);
    assert.equal(htmlOff.includes("动态形象工坊"), false);

    // Enable flag + activate dynamic rig
    const rig = createDefaultLiveAvatarRig("snow-fox");
    setLiveAvatarDiyEnabled(true, { fromRemote: true });
    setLiveAvatarRig(rig, { fromRemote: true, activate: true });
    assert.equal(isLiveAvatarActive(), true);
    assert.equal(resolveEffectiveAvatarId(), "live-rig:snow-fox");
    assert.match(
      resolveSidebarAssistantAvatarSrc(assistantAvatarStore.get().avatarId, (p) => `/assets/${p}`),
      /live-rigs\/snow-fox\/preview\.webp$/,
    );

    const htmlOn = renderToStaticMarkup(
      createElement(AssistantAvatarChooser, { variant: "stage", assistantName: "小羊" }),
    );
    assert.equal(htmlOn.includes('data-testid="live-avatar-stage"'), true);
    assert.equal(htmlOn.includes('data-live-avatar-bg="#FFFFFF"'), true);

    // Toggle flag OFF -> cleans up immediately back to preserved kuro-cat without erasing rig
    setLiveAvatarDiyEnabled(false, { fromRemote: true });
    assert.equal(isLiveAvatarActive(), false);
    assert.equal(resolveEffectiveAvatarId(), "kuro-cat");
    assert.equal(assistantAvatarStore.get().liveAvatarRig?.id, "live-rig:snow-fox");
    assert.match(
      resolveSidebarAssistantAvatarSrc(assistantAvatarStore.get().avatarId, (p) => `/assets/${p}`),
      /avatars\/kuro-cat\.webp$/,
    );

    // Re-enabling cleanly restores the active live rig
    setLiveAvatarDiyEnabled(true, { fromRemote: true });
    assert.equal(isLiveAvatarActive(), true);
    assert.equal(resolveEffectiveAvatarId(), "live-rig:snow-fox");
  });

  test("PBT: 2nd-order spring-damper physics & mesh deformer stay finite and bounded across 5,000 adversarial steps + real animation delta", () => {
    const rand = mulberry32(20261219);
    const rig = createDefaultLiveAvatarRig("cloud-lamb");
    const manifest = resolveLiveAvatarPresetManifest("cloud-lamb");
    const physics = createLiveAvatarPhysicsState();

    // 1. Verify mesh topology invariants across all preset layers
    for (const layer of manifest.layers) {
      const mesh = buildLayerMesh(layer.rect, layer.grid[0], layer.grid[1], null);
      assert.equal(mesh.indices.length % 3, 0);
      assert.ok(mesh.triangleCount > 0);
      for (let i = 0; i < mesh.indices.length; i += 1) {
        const idx = mesh.indices[i]!;
        assert.ok(idx >= 0 && idx < mesh.vertexCount, `vertex index out of bounds in ${layer.id}`);
      }
    }

    // 2. 5,000 consecutive adversarial steps (including huge dt=10s, NaN, negative dt, periodic tapHops)
    for (let step = 0; step < 5000; step += 1) {
      if (step % 75 === 0) {
        triggerLiveAvatarTapHop(physics, 1.5);
      }
      const adversarialDt =
        step % 250 === 0
          ? 10.0
          : step % 311 === 0
            ? Number.NaN
            : step % 401 === 0
              ? -0.5
              : 0.004 + rand() * 0.04;

      stepLiveAvatarPhysics(
        physics,
        {
          headX: rand() * 2 - 1,
          headY: rand() * 2 - 1,
          headZ: rand() * 2 - 1,
          gazeX: rand() * 2 - 1,
          gazeY: rand() * 2 - 1,
          mouthOpen: rand(),
          physicsStrength: rand() * 1.5,
        },
        adversarialDt,
      );

      for (const [k, ch] of Object.entries(physics)) {
        assert.ok(Number.isFinite(ch.value), `spring ${k}.value became non-finite at step ${step}`);
        assert.ok(Number.isFinite(ch.velocity), `spring ${k}.velocity became non-finite at step ${step}`);
        assert.ok(Math.abs(ch.value) <= 3.01, `spring ${k}.value diverged: ${ch.value}`);
      }
    }

    // 3. 250 random pose deformation checks + real animation delta proof (active vs reducedMotion)
    const frontHairLayer = manifest.layers.find((l) => l.role === "front_hair")!;
    const frontMesh = buildLayerMesh(frontHairLayer.rect, frontHairLayer.grid[0], frontHairLayer.grid[1], null);
    const outA = new Float32Array(frontMesh.basePositions.length);
    const outB = new Float32Array(frontMesh.basePositions.length);

    const freshPhysics = createLiveAvatarPhysicsState();
    const poseT0 = evaluateLiveAvatarPose({
      rig,
      physics: freshPhysics,
      mood: "idle",
      elapsedSec: 0,
      dtSec: 0.016,
      pointerX: -0.6,
      pointerY: -0.3,
      pointerActive: true,
    });
    deformLayerMeshVertices(frontMesh, frontHairLayer, poseT0, manifest.headPivot, outA);

    for (let i = 1; i <= 35; i += 1) {
      evaluateLiveAvatarPose({
        rig,
        physics: freshPhysics,
        mood: "idle",
        elapsedSec: i * 0.02,
        dtSec: 0.02,
        pointerX: 0.85,
        pointerY: 0.45,
        pointerActive: true,
      });
    }
    const poseT1 = evaluateLiveAvatarPose({
      rig,
      physics: freshPhysics,
      mood: "idle",
      elapsedSec: 0.72,
      dtSec: 0.02,
      pointerX: 0.85,
      pointerY: 0.45,
      pointerActive: true,
    });
    deformLayerMeshVertices(frontMesh, frontHairLayer, poseT1, manifest.headPivot, outB);

    let maxDelta = 0;
    for (let i = 0; i < outA.length; i += 1) {
      assert.ok(Number.isFinite(outA[i]) && Number.isFinite(outB[i]));
      maxDelta = Math.max(maxDelta, Math.abs(outB[i]! - outA[i]!));
    }
    assert.ok(maxDelta > 0.005, `expected measurable live vertex animation delta, got ${maxDelta}`);

    // Reduced-motion freeze produces identical static pose across elapsed timestamps
    const red0 = evaluateLiveAvatarPose({
      rig,
      physics: createLiveAvatarPhysicsState(),
      mood: "idle",
      elapsedSec: 0,
      dtSec: 0.016,
      pointerX: 1,
      pointerY: 1,
      pointerActive: true,
      reducedMotion: true,
    });
    const red1 = evaluateLiveAvatarPose({
      rig,
      physics: createLiveAvatarPhysicsState(),
      mood: "idle",
      elapsedSec: 3.5,
      dtSec: 0.016,
      pointerX: -1,
      pointerY: -1,
      pointerActive: true,
      reducedMotion: true,
    });
    assert.deepEqual(red0, red1);
  });

  test("local single-image splitter edge flood-fill removes pure white background while preserving center subject", () => {
    const w = 32;
    const h = 32;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const o = (y * w + x) * 4;
        const inSubject = x >= 10 && x <= 22 && y >= 10 && y <= 22;
        rgba[o] = inSubject ? 140 : 255;
        rgba[o + 1] = inSubject ? 90 : 255;
        rgba[o + 2] = inSubject ? 180 : 255;
        rgba[o + 3] = 255;
      }
    }
    removeSolidEdgeBackground(rgba, w, h);
    // All 4 corners become transparent
    assert.equal(rgba[3], 0);
    assert.equal(rgba[(w - 1) * 4 + 3], 0);
    assert.equal(rgba[(h - 1) * w * 4 + 3], 0);
    assert.equal(rgba[((h - 1) * w + (w - 1)) * 4 + 3], 0);
    // Center subject stays opaque
    assert.equal(rgba[(16 * w + 16) * 4 + 3], 255);
  });

  test("QA-R1 regression: Dark-mode active pills use var(--on-primary), 2x2 IO grid & live clarity previews wired", async t => {
    // Exercise the shipped dialog with the global polish stylesheet. Counting
    // CSS declarations cannot detect a later rule overriding the button ink.
    const { runRendererProbe } = await import("./_v0347Renderer.mjs");
    const entry = String.raw`
      import { createElement } from "react";
      import { createRoot } from "react-dom/client";
      import { LiveAvatarDiyModal } from "/src/components/LiveAvatarDiyModal.tsx";
      import "/src/styles/tokens.css";
      import "/src/styles/app.css";
      import "/src/styles/live-avatar.css";
      import "/src/styles/shell.css";
      import "/src/styles/ui-flagship-polish.css";

      const get = id => document.querySelector('[data-testid="live-avatar-' + id + '"]');
      const thumbs = () => [...get("multisize-preview").querySelectorAll("img")];
      const ready = () => thumbs().every(img => img.complete && img.naturalWidth > 0 && img.src.startsWith("data:image/"));
      const rect = node => node.getBoundingClientRect();
      const hit = node => {
        const r = rect(node);
        return node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      };
      const token = name => {
        const sample = document.createElement("span");
        sample.style.color = "var(--" + name + ")";
        document.body.append(sample);
        const color = getComputedStyle(sample).color;
        sample.remove();
        return color;
      };
      let prior;
      window.run = {
        get, ready,
        edit() {
          prior = thumbs()[0].src;
          get("acc-glasses").click();
        },
        changed: () => ready() && thumbs().every(img => img.src !== prior),
        async inspect(theme) {
          document.documentElement.dataset.theme = theme;
          const root = get("diy-modal");
          // Await actual entrance/colour transitions, not a machine-dependent timer.
          await new Promise(resolve => requestAnimationFrame(() => resolve()));
          await Promise.allSettled(document.getAnimations()
            .filter(anim => anim.effect?.getComputedTiming().iterations !== Infinity)
            .map(anim => anim.finished));
          const controls = [...root.querySelectorAll("button")];
          const primary = controls.filter(el => getComputedStyle(el).backgroundColor === token("primary"));
          const dialog = root.closest('[role="dialog"]');
          const bounds = rect(dialog);
          const content = rect(root);
          return {
            covers: ["Top", "Right", "Bottom", "Left"].every(side =>
              Math.abs(bounds[side.toLowerCase()] - content[side.toLowerCase()]) <= parseFloat(getComputedStyle(dialog)["border" + side + "Width"]) + 1),
            saveIsPrimary: primary.includes(get("save-btn")),
            readable: primary.every(el => getComputedStyle(el).color === token("on-primary")),
            selected: controls.some(el => el.getAttribute("aria-pressed") === "true" && hit(el)),
            sizes: thumbs().map(el => rect(el).width),
          };
        },
        files() {
          const buttons = ["upload-single", "import-json", "export-png", "export-json"].map(id => get(id + "-btn"));
          const [a,b,c,d] = buttons.map(rect);
          return {
            accessible: buttons.every(node => hit(node) && !node.disabled && node.textContent.trim()),
            labels: buttons.map(el => el.textContent.trim()),
            aligned: a.left === c.left && b.left === d.left && a.top === b.top && c.top === d.top && a.right <= b.left && a.bottom <= c.top,
          };
        },
      };
      createRoot(document.getElementById("test")).render(createElement(LiveAvatarDiyModal, {open:true, onOpenChange() {}}));
    `;
    await runRendererProbe(t, {entry, entries: ["src/components/LiveAvatarDiyModal.tsx"]}, async page => {
      await page.setViewport(960, 720);
      await page.waitFor('run.get("save-btn")?.disabled === false && run.ready()');
      for (const theme of ["dark", "light"]) {
        assert.deepEqual(await page.evalJson(`run.inspect("${theme}")`), {
          covers: true, saveIsPrimary: true, readable: true, selected: true, sizes: [40, 22],
        }, theme);
      }
      await page.evalJson("run.edit(); true");
      await page.waitFor("run.changed()");
      await page.evalJson('run.get("tab-lips").click(); true');
      await page.waitFor('run.get("slider-cheekY") != null');
      assert.equal(await page.evalJson(`[...document.querySelectorAll('[role="slider"]')].every(el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
      })`), true, "all face controls reachable above the footer");
      await page.evalJson('run.get("tab-files").click(); true');
      await page.waitFor('run.get("export-json-btn") != null');
      const files = await page.evalJson("run.files()");
      assert.ok(files.accessible && files.aligned);
      assert.match(files.labels[1], /导入.*参数/);
      assert.match(files.labels[3], /导出.*JSON/i);
      // A tall narrow window should use its available height instead of cutting
      // through the accessory row at the landscape dialog's height cap.
      await page.setViewport(390, 844);
      await page.evalJson('run.get("tab-appearance").click(); true');
      await page.waitFor('run.get("acc-glasses") != null');
      assert.equal(await page.evalJson(`[...document.querySelectorAll('[data-testid^="live-avatar-acc-"]')].every(el => {
        const r = el.getBoundingClientRect();
        return r.bottom <= run.get("save-btn").getBoundingClientRect().top &&
          el.contains(document.elementFromPoint(r.x + r.width/2, r.bottom - 1));
      })`), true, "accessories fit above actions");
      assert.deepEqual(page.pageErrors, []);
      assert.deepEqual(page.consoleErrors, []);
    });
  });

  test("QA-R1 regression: single-image upload strictly enforces <= 10 MB cap and raster-only MIME/data-URL", async () => {
    assert.equal(validateLiveAvatarUploadFile({ size: 0, type: "image/png" }).ok, false);
    assert.equal(
      validateLiveAvatarUploadFile({ size: MAX_LIVE_AVATAR_UPLOAD_BYTES + 1, type: "image/png" }).ok,
      false,
    );
    assert.equal(validateLiveAvatarUploadFile({ size: 2048, type: "image/svg+xml" }).ok, false);
    assert.equal(validateLiveAvatarUploadFile({ size: 2048, type: "text/html" }).ok, false);
    assert.equal(validateLiveAvatarUploadFile({ size: 2048, type: "image/png" }).ok, true);
    assert.equal(validateLiveAvatarUploadFile({ size: 2048, type: "image/webp" }).ok, true);
    assert.equal(validateLiveAvatarUploadFile({ size: 2048, type: "image/jpeg" }).ok, true);

    assert.equal(isSafeRasterImageDataUrl("data:image/svg+xml;base64,PHN2Zy8+"), false);
    assert.equal(isSafeRasterImageDataUrl("data:text/html;base64,PHNjcmlwdD4="), false);
    assert.equal(isSafeRasterImageDataUrl("data:image/png;base64,iVBORw0KGgo="), true);
    assert.equal(isSafeRasterImageDataUrl("data:image/webp;base64,UklGRg=="), true);

    await assert.rejects(
      () => splitUploadedImageDataUrl("data:image/svg+xml;base64,PHN2Zy8+"),
      /PNG \/ WebP \/ JPG/,
    );
  });
});
