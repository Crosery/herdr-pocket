import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { afterEach, describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  ACTION_CHAIN_PLUGIN_ID,
  TEA_PROFILE_AVATAR_IDS,
  createDefaultLiveAvatarRig,
} from "@herdr-pocket/protocol";
import {
  ASSISTANT_AVATAR_OPTIONS,
  COMPANION_CHARACTERS,
  DEFAULT_ASSISTANT_AVATAR_ID,
  INK_SCENE_ART,
  POCKET_INK_ART,
  addCustomAvatarImage,
  assistantAvatarStore,
  normalizeLegacyAvatarId,
  removeCustomAvatarImage,
  resolveCompanionCharacter,
  resolveCompanionMoodAsset,
  resolveCompanionMoodMotionVideo,
  resolveEffectiveAvatarId,
  resolveProductBrandAvatar,
  resolveSidebarAssistantAvatarSrc,
  setAssistantAvatarId,
  setLiveAvatarDiyEnabled,
  setLiveAvatarRig,
} from "../src/lib/assistantAvatarStore.ts";
import {
  CAPABILITY_PLUGIN_AVATAR_ASSETS,
  COMPUTER_USE_PLUGIN_ID,
  buildActionChainMarketplaceItem,
  buildComputerUseFallbackItem,
  resolveCapabilityPluginAvatarAsset,
} from "../src/lib/extensions.ts";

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

const { ProductBrandAvatar, PRODUCT_BRAND_AVATAR_STATIC_MAX_PX } = await import("../src/components/ProductBrandAvatar.tsx");
const { AssistantAvatarChooser } = await import("../src/components/AssistantAvatarChooser.tsx");
const { XiaoyangOrb } = await import("../src/components/MascotAndVendor.tsx");

const DESKTOP_ROOT = resolve(new URL("..", import.meta.url).pathname);
const REPO_ROOT = resolve(DESKTOP_ROOT, "../..");
const PUBLIC_ASSETS = resolve(DESKTOP_ROOT, "public/assets");

function walkFiles(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, acc);
    else acc.push(full);
  }
  return acc;
}

const SAMPLE_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("P0 Brand, Avatar, Google Flow Plugin Art & Retro Ink Removal Guardrails", () => {
  afterEach(() => {
    setLiveAvatarDiyEnabled(false, { fromRemote: true });
    setLiveAvatarRig(null, { fromRemote: true, snapshotDataUrl: null, customSourceDataUrl: null });
    for (const c of [...assistantAvatarStore.get().customAvatars]) {
      removeCustomAvatarImage(c.id);
    }
    setAssistantAvatarId(DEFAULT_ASSISTANT_AVATAR_ID, { fromRemote: true });
  });

  test("1. zero xiaoyang-ink*, xiaoyang-pocket*, or xiaoyang-mono.png assets exist on disk and zero 复古墨线造型 exists in UI", () => {
    const desktopAssets = walkFiles(PUBLIC_ASSETS);
    const mobileAssets = walkFiles(resolve(REPO_ROOT, "apps/mobile/assets"));
    const allAssetPaths = [...desktopAssets, ...mobileAssets];

    const forbidden = allAssetPaths.filter((p) =>
      /(?:xiaoyang-ink|xiaoyang-mono|xiaoyang-pocket)/i.test(p),
    );
    assert.deepEqual(forbidden, [], `Retired monochrome/ink assets must be deleted: ${forbidden.join(", ")}`);

    // UI source & rendered AssistantAvatarChooser must contain ZERO 复古墨线造型
    const chooserSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantAvatarChooser.tsx"), "utf8");
    assert.equal(chooserSrc.includes("复古墨线造型"), false, "AssistantAvatarChooser must not render 复古墨线造型");
    assert.equal(chooserSrc.includes("assistant-ink-drawer-toggle"), false, "Ink drawer toggle must be removed");

    // Pickable rosters contain ONLY the 6 full-color official companion avatars
    const expectedIds = [
      "xiaoyang-color",
      "xiaoyang-night",
      "kuro-cat",
      "shiba-dev",
      "fox-architect",
      "panda-ops",
    ];
    assert.deepEqual(COMPANION_CHARACTERS.map((c) => c.id), expectedIds);
    assert.deepEqual(ASSISTANT_AVATAR_OPTIONS.map((o) => o.id), expectedIds);
    assert.deepEqual([...TEA_PROFILE_AVATAR_IDS], expectedIds);

    // Every referenced scene/mood/companion asset exists on disk
    for (const ch of COMPANION_CHARACTERS) {
      assert.equal(existsSync(resolve(PUBLIC_ASSETS, ch.previewAsset)), true, `missing ${ch.previewAsset}`);
    }
    for (const entry of Object.values(INK_SCENE_ART)) {
      assert.equal(entry.asset.includes("xiaoyang-ink"), false, `INK_SCENE_ART.${entry.key} must not reference xiaoyang-ink`);
      assert.equal(existsSync(resolve(PUBLIC_ASSETS, entry.asset)), true, `missing ${entry.asset}`);
    }
    for (const entry of Object.values(POCKET_INK_ART)) {
      assert.equal(entry.asset.includes("xiaoyang-ink"), false, `POCKET_INK_ART.${entry.key} must not reference xiaoyang-ink`);
      assert.equal(existsSync(resolve(PUBLIC_ASSETS, entry.asset)), true, `missing ${entry.asset}`);
    }
  });

  test("2. legacy xiaoyang-ink / xiaoyang-ink-* / xiaoyang / xiaoyang-pocket configs migrate cleanly to 1st default full-color lamb", () => {
    const legacyIds = [
      "xiaoyang-ink",
      "xiaoyang",
      "xiaoyang-pocket",
      "xiaoyang-ink-pocket-wave",
      "xiaoyang-ink-pocket-peek",
      "xiaoyang-ink-pocket-cheer",
      "xiaoyang-ink-browser",
      "xiaoyang-ink-workbench",
      "xiaoyang-ink-command",
      "xiaoyang-ink-calendar",
      "xiaoyang-ink-telemetry",
      "xiaoyang-ink-mobile",
    ];

    for (const legacyId of legacyIds) {
      assert.equal(normalizeLegacyAvatarId(legacyId), DEFAULT_ASSISTANT_AVATAR_ID);
      assert.equal(resolveCompanionCharacter(legacyId).id, DEFAULT_ASSISTANT_AVATAR_ID);
      assert.equal(resolveEffectiveAvatarId(legacyId), DEFAULT_ASSISTANT_AVATAR_ID);

      const moodAsset = resolveCompanionMoodAsset(legacyId, "idle");
      assert.equal(moodAsset, "companions/color-xiaoyang/default.webp");
      assert.equal(existsSync(resolve(PUBLIC_ASSETS, moodAsset)), true);

      const motionVideo = resolveCompanionMoodMotionVideo(legacyId, "thinking");
      assert.equal(motionVideo, "motion/xiaoyang-color/thinking.mp4");
      assert.equal(existsSync(resolve(PUBLIC_ASSETS, motionVideo!)), true);

      const chosen = setAssistantAvatarId(legacyId, { fromRemote: true });
      assert.equal(chosen.id, DEFAULT_ASSISTANT_AVATAR_ID);
      assert.equal(assistantAvatarStore.get().avatarId, DEFAULT_ASSISTANT_AVATAR_ID);

      const sidebarSrc = resolveSidebarAssistantAvatarSrc(legacyId, (r) => `./assets/${r}`);
      assert.equal(sidebarSrc, "./assets/companions/color-xiaoyang/default.webp");
    }
  });

  test("3. ProductBrandAvatar & XiaoyangOrb dynamically follow official, DIY Live2D, and custom avatars with 0 WebGL canvas at <=44px", () => {
    // (a) Default = 1st official full-color lamb on pure #FFFFFF
    const defaultBrand = resolveProductBrandAvatar((r) => `./assets/${r}`);
    assert.equal(defaultBrand.sourceKind, "official");
    assert.equal(defaultBrand.avatarId, "xiaoyang-color");
    assert.equal(defaultBrand.src, "./assets/brand/logo-160.webp");
    assert.equal(existsSync(resolve(PUBLIC_ASSETS, "brand/logo-160.webp")), true);

    const htmlDefault = renderToStaticMarkup(createElement(ProductBrandAvatar, { size: 20, testId: "brand-20" }));
    assert.ok(htmlDefault.includes('src="./assets/brand/logo-160.webp"'));
    assert.ok(htmlDefault.includes("background-color:#FFFFFF"));
    assert.equal(htmlDefault.includes("<canvas"), false, "Brand avatar at <=44px must NEVER mount a canvas/WebGL context");

    // (b) Switching to another official full-color companion updates ProductBrandAvatar & XiaoyangOrb
    setAssistantAvatarId("fox-architect", { fromRemote: true });
    const htmlFox = renderToStaticMarkup(createElement(ProductBrandAvatar, { size: 24 }));
    assert.ok(htmlFox.includes('src="./assets/avatars/fox-architect.webp"'));
    assert.ok(htmlFox.includes('data-avatar-id="fox-architect"'));
    assert.equal(htmlFox.includes("<canvas"), false);

    const orbFox = renderToStaticMarkup(createElement(XiaoyangOrb, { mood: "hello", size: 40 }));
    assert.ok(orbFox.includes('src="./assets/avatars/fox-architect.webp"'));

    // (c) Custom uploaded image updates ProductBrandAvatar & XiaoyangOrb everywhere
    const uploaded = addCustomAvatarImage(SAMPLE_PNG_DATA_URL);
    assert.ok(uploaded);
    const htmlCustom = renderToStaticMarkup(createElement(ProductBrandAvatar, { size: PRODUCT_BRAND_AVATAR_STATIC_MAX_PX }));
    assert.ok(htmlCustom.includes(`src="${SAMPLE_PNG_DATA_URL}"`));
    assert.ok(htmlCustom.includes('data-avatar-kind="custom"'));
    assert.equal(htmlCustom.includes("<canvas"), false);

    const orbCustom = renderToStaticMarkup(createElement(XiaoyangOrb, { mood: "working", size: 44 }));
    assert.ok(orbCustom.includes(`src="${SAMPLE_PNG_DATA_URL}"`));

    // (d) Live2D DIY avatar enabled & activated updates ProductBrandAvatar & XiaoyangOrb with 0 WebGL canvas at <=44px
    const rig = createDefaultLiveAvatarRig("snow-fox");
    setLiveAvatarDiyEnabled(true, { fromRemote: true });
    setLiveAvatarRig(rig, { activate: true, fromRemote: true, snapshotDataUrl: SAMPLE_PNG_DATA_URL });

    const htmlLiveSnap = renderToStaticMarkup(createElement(ProductBrandAvatar, { size: 20 }));
    assert.ok(htmlLiveSnap.includes(`src="${SAMPLE_PNG_DATA_URL}"`));
    assert.ok(htmlLiveSnap.includes('data-avatar-kind="live-diy"'));
    assert.equal(htmlLiveSnap.includes("<canvas"), false, "DIY Live avatar at <=44px must use static thumbnail with 0 WebGL contexts");

    // Without snapshot, falls back cleanly to pure-white preset preview.webp
    setLiveAvatarRig(rig, { activate: true, fromRemote: true, snapshotDataUrl: null });
    const htmlLivePreset = renderToStaticMarkup(createElement(ProductBrandAvatar, { size: 32 }));
    assert.ok(htmlLivePreset.includes('src="./assets/live-rigs/snow-fox/preview.webp"'));
    assert.equal(existsSync(resolve(PUBLIC_ASSETS, "live-rigs/snow-fox/preview.webp")), true);

    const orbLive = renderToStaticMarkup(createElement(XiaoyangOrb, { mood: "hello", size: 40 }));
    assert.ok(orbLive.includes('src="./assets/live-rigs/snow-fox/preview.webp"'));
    assert.equal(orbLive.includes("<canvas"), false);

    // Turning DIY OFF cleanly restores preserved static official companion
    setLiveAvatarDiyEnabled(false, { fromRemote: true });
    const htmlRestored = renderToStaticMarkup(createElement(ProductBrandAvatar, { size: 20 }));
    assert.ok(htmlRestored.includes('src="./assets/avatars/fox-architect.webp"'));
  });

  test("4. all 3 capability plugins (ai-browser, computer-use, action-chain) resolve to full-color WebP avatars on disk <= 45 KB", () => {
    const aiBrowserPath = resolveCapabilityPluginAvatarAsset({ id: "ai-browser" });
    const openCuPath = resolveCapabilityPluginAvatarAsset(buildComputerUseFallbackItem(false));
    const actionChainPath = resolveCapabilityPluginAvatarAsset(
      buildActionChainMarketplaceItem({ installed: false, enabled: false }),
    );
    const genericPath = resolveCapabilityPluginAvatarAsset({ id: "custom-webhook-helper" });

    assert.equal(aiBrowserPath, CAPABILITY_PLUGIN_AVATAR_ASSETS["ai-browser"]);
    assert.equal(openCuPath, CAPABILITY_PLUGIN_AVATAR_ASSETS[COMPUTER_USE_PLUGIN_ID]);
    assert.equal(actionChainPath, CAPABILITY_PLUGIN_AVATAR_ASSETS[ACTION_CHAIN_PLUGIN_ID]);
    assert.equal(genericPath, null);

    for (const rel of Object.values(CAPABILITY_PLUGIN_AVATAR_ASSETS)) {
      const full = resolve(PUBLIC_ASSETS, rel);
      assert.equal(existsSync(full), true, `missing capability plugin avatar: ${rel}`);
      const size = statSync(full).size;
      assert.ok(size > 1_000 && size <= 45 * 1024, `${rel} size ${size}B must be within (1KB, 45KB]`);
      const buf = readFileSync(full);
      assert.equal(buf.subarray(0, 4).toString("ascii"), "RIFF", `${rel} must be a valid WebP container`);
      assert.equal(buf.subarray(8, 12).toString("ascii"), "WEBP", `${rel} must be a valid WebP image`);
    }

    // Verify AssistantAvatarChooser stage renders cleanly without throwing
    const chooserHtml = renderToStaticMarkup(
      createElement(AssistantAvatarChooser, { variant: "stage", assistantName: "小羊", mood: "idle" }),
    );
    assert.ok(chooserHtml.includes("background-color:#FFFFFF"));
    assert.equal(chooserHtml.includes("复古墨线"), false);
  });
});
