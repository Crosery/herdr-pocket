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

// Exact baseline SHA-256 digests of the 6 existing beloved companion avatars (MUST remain byte-for-byte untouched).
const IMMUTABLE_SIX_COMPANION_SHA256: Readonly<Record<string, string>> = {
  "companions/color-xiaoyang/default.webp":
    "7c40443b2ca8ea593e7a8125820fbfe51255d3472df586425a8dd569baf2172b",
  "avatars/xiaoyang-night.webp":
    "a6d1d7d7a1694b27ae5fd5d714a66cc654e5488a428354863a2b588d65f1fdb5",
  "avatars/kuro-cat.webp":
    "6e481dc79cfd55c01e09bdee88426f02a4652beaca0b838f13989353dc5b0132",
  "avatars/shiba-dev.webp":
    "7462ed6c85ca7b012c1d93dd946ca23d541f9ec8b8cee423422566e6a4fc58bf",
  "avatars/fox-architect.webp":
    "f328bbb66026d92e8326056e39d1a8120b68873910c41c5b7e2507c26c05fcde",
  "avatars/panda-ops.webp":
    "75a5730615da8de495e13cbe37b1fe2a70d824db112c6df529f191e048896975",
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

  test("QA-R1 regression: Dark-mode active pills use var(--on-primary), 2x2 IO grid & live clarity previews wired", () => {
    const css = readFileSync(resolve(DESKTOP_ROOT, "src/styles/live-avatar.css"), "utf8");
    const modalTsx = readFileSync(resolve(DESKTOP_ROOT, "src/components/LiveAvatarDiyModal.tsx"), "utf8");

    // Every block with `background: var(--primary)` must NEVER pair with hardcoded white ink;
    // every text-bearing primary pill/badge block must explicitly use `color: var(--on-primary)`.
    const blocks = css.split("}");
    let primaryTextBlocks = 0;
    for (const block of blocks) {
      if (/background\s*:\s*var\(--primary\)/.test(block)) {
        assert.doesNotMatch(block, /(?:^|[\s;])color\s*:\s*#(?:fff|ffffff)\b/i, `primary block uses hardcoded white ink:\n${block}`);
        if (/(?:^|[\s;])color\s*:/.test(block)) {
          primaryTextBlocks += 1;
          assert.match(block, /(?:^|[\s;])color\s*:\s*var\(--on-primary\)/, `primary pill block missing var(--on-primary):\n${block}`);
        }
      }
    }
    assert.ok(primaryTextBlocks >= 4, `expected >= 4 primary pill/badge CSS blocks with var(--on-primary), found ${primaryTextBlocks}`);

    // Clean 2x2 IO button grid & accurate labels
    assert.match(css, /\.la-io-row\s*\{[^}]*display\s*:\s*grid[^}]*grid-template-columns\s*:\s*repeat\(2,/s);
    assert.match(modalTsx, /<span>导入参数<\/span>/);
    assert.match(modalTsx, /<span>导出 JSON<\/span>/);
    assert.match(modalTsx, /captureCompactPureWhiteSnapshot\(stageCanvasRef\.current\)/);
    assert.match(modalTsx, /src=\{clarityPreviewSrc\}/);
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
