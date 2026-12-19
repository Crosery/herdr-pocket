import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  LIVE_AVATAR_BACKGROUND_HEX,
  createDefaultLiveAvatarRig,
  isLiveAvatarId,
  normalizeLiveAvatarHexColor,
  normalizeLiveAvatarId,
  normalizeLiveAvatarRigConfig,
  normalizeSyncedAvatarId,
  parseLiveAvatarRigConfig,
} from "../src/index.ts";

describe("LiveAvatarRigConfigV1 protocol contract & strict validation", () => {
  test("createDefaultLiveAvatarRig produces valid pure-white #FFFFFF rig config", () => {
    const rig = createDefaultLiveAvatarRig("cloud-lamb");
    assert.equal(rig.version, 1);
    assert.equal(rig.id, "live-rig:cloud-lamb");
    assert.equal(rig.presetId, "cloud-lamb");
    assert.equal(rig.background, LIVE_AVATAR_BACKGROUND_HEX);
    assert.equal(rig.appearance.hairTintHex, null);
    assert.equal(rig.appearance.irisTintHex, null);
    assert.deepEqual(rig.appearance.accessories, []);
    assert.equal(rig.appearance.defaultExpression, "idle");
    assert.equal(rig.motion.pointerFollow, true);
    assert.equal(rig.motion.autoBlink, true);
    assert.equal(rig.motion.autoBreath, true);
    assert.equal(rig.motion.physicsStrength, 1);

    const parsed = parseLiveAvatarRigConfig(rig);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.value.background, "#FFFFFF");
      assert.equal(parsed.value.id, "live-rig:cloud-lamb");
    }
  });

  test("normalizeSyncedAvatarId & normalizeLiveAvatarId accept valid live-rig slugs and reject traversal/XSS", () => {
    assert.equal(isLiveAvatarId("live-rig:cloud-lamb"), true);
    assert.equal(normalizeLiveAvatarId("  live-rig:snow-fox_2 "), "live-rig:snow-fox_2");
    assert.equal(normalizeSyncedAvatarId("live-rig:star-cat"), "live-rig:star-cat");
    assert.equal(normalizeSyncedAvatarId("xiaoyang-color"), "xiaoyang-color");

    for (const bad of [
      "",
      "../etc/passwd",
      "live-rig:../evil",
      "live-rig:foo/bar",
      "live-rig:foo\\bar",
      "live-rig:<script>alert(1)</script>",
      "javascript:alert(1)",
      "live-rig:",
      "live-rig:" + "a".repeat(60),
      "has space",
      "live-rig:has space",
    ]) {
      assert.equal(normalizeSyncedAvatarId(bad), undefined, `must reject avatarId: ${bad}`);
      assert.equal(normalizeLiveAvatarId(bad), undefined, `must reject liveAvatarId: ${bad}`);
    }
  });

  test("normalizeLiveAvatarHexColor strictly validates hex and blocks CSS/XSS payloads", () => {
    assert.equal(normalizeLiveAvatarHexColor(null), null);
    assert.equal(normalizeLiveAvatarHexColor(""), null);
    assert.equal(normalizeLiveAvatarHexColor("#aabbcc"), "#AABBCC");
    for (const bad of [
      "#fff",
      "red",
      "#AABBCC; background:url(javascript:alert(1))",
      "<svg onload=alert(1)>",
      12345,
      {},
    ]) {
      assert.equal(normalizeLiveAvatarHexColor(bad), undefined, `must reject hex: ${String(bad)}`);
    }
  });

  test("parseLiveAvatarRigConfig rejects non-white background, unknown preset/accessories, XSS, traversal, and NaN/out-of-bounds", () => {
    const base = createDefaultLiveAvatarRig("snow-fox");

    const badPayloads: unknown[] = [
      null,
      "string",
      [],
      { ...base, version: 2 },
      { ...base, id: "live-rig:../secret" },
      { ...base, id: "<img src=x onerror=alert(1)>" },
      { ...base, presetId: "evil-preset" },
      { ...base, background: "#000000" },
      { ...base, background: "transparent" },
      { ...base, appearance: { ...base.appearance, hairTintHex: "url(evil)" } },
      { ...base, appearance: { ...base.appearance, irisTintHex: "#12345" } },
      { ...base, appearance: { ...base.appearance, accessories: ["../evil.webp"] } },
      { ...base, appearance: { ...base.appearance, defaultExpression: "angry-evil" } },
      { ...base, appearance: { ...base.appearance, scale: Number.NaN } },
      { ...base, motion: { ...base.motion, physicsStrength: Number.POSITIVE_INFINITY } },
      { ...base, motion: { ...base.motion, pointerFollow: "yes" } },
      {
        ...base,
        customLayout: {
          face: [-0.2, 0.2, 0.5, 0.5],
          eyeL: [0.3, 0.4, 0.1, 0.1],
          eyeR: [0.5, 0.4, 0.1, 0.1],
          mouth: [0.4, 0.6, 0.1, 0.1],
        },
      },
      {
        ...base,
        customLayout: {
          face: [0.2, 0.2, 0.9, 0.5],
          eyeL: [0.3, 0.4, 0.1, 0.1],
          eyeR: [0.5, 0.4, 0.1, 0.1],
          mouth: [0.4, 0.6, 0.1, 0.1],
        },
      },
    ];

    for (const payload of badPayloads) {
      const res = parseLiveAvatarRigConfig(payload);
      assert.equal(res.ok, false, `expected rejection for ${JSON.stringify(payload)}`);
    }

    // Valid custom-upload with customLayout & tinted colors passes cleanly
    const validCustom = parseLiveAvatarRigConfig({
      ...base,
      id: "live-rig:custom-test",
      presetId: "custom-upload",
      appearance: {
        hairTintHex: "#f4b8cc",
        irisTintHex: "#4d9bf0",
        accessories: ["glasses", "halo_stars", "glasses"], // deduped cleanly
        defaultExpression: "starry",
        scale: 1.5, // clamped to max 1.25
        offsetX: -0.5, // clamped to -0.15
        offsetY: 0.05,
      },
      motion: {
        pointerFollow: true,
        autoBlink: false,
        autoBreath: true,
        physicsStrength: 2.4, // clamped to 1.5
      },
      customLayout: {
        face: [0.25, 0.2, 0.5, 0.5],
        eyeL: [0.32, 0.44, 0.14, 0.12],
        eyeR: [0.54, 0.44, 0.14, 0.12],
        mouth: [0.43, 0.62, 0.14, 0.08],
      },
    });
    assert.equal(validCustom.ok, true);
    if (validCustom.ok) {
      assert.equal(validCustom.value.appearance.hairTintHex, "#F4B8CC");
      assert.equal(validCustom.value.appearance.irisTintHex, "#4D9BF0");
      assert.deepEqual(validCustom.value.appearance.accessories, ["glasses", "halo_stars"]);
      assert.equal(validCustom.value.appearance.scale, 1.25);
      assert.equal(validCustom.value.appearance.offsetX, -0.15);
      assert.equal(validCustom.value.motion.physicsStrength, 1.5);
    }

    assert.equal(normalizeLiveAvatarRigConfig(null), null);
    assert.equal(normalizeLiveAvatarRigConfig({ bad: true }), undefined);
  });
});
