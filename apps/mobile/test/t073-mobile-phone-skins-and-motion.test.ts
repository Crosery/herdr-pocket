/**
 * Focused regression tests for Mobile (Android & iOS) per-assistant Phone Skins
 * and calibrated silky motion physics constants.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test, { describe } from "node:test";
import {
  DEFAULT_MOBILE_PHONE_SKIN_ID,
  MOBILE_PHONE_SKINS,
  resolveMobilePhoneSkin,
  useMobilePhoneSkins,
} from "../src/lib/mobilePhoneSkins.ts";

describe("Mobile Phone Skins & Silky Motion Physics", () => {
  test("ships 5 Light/Dark curated phone skins and enforces assistant override > global default > built-in", () => {
    assert.equal(MOBILE_PHONE_SKINS.length, 5);
    const store = useMobilePhoneSkins.getState();
    store.setGlobalSkin(DEFAULT_MOBILE_PHONE_SKIN_ID);
    store.clearAssistantSkin("bot_qa");

    assert.equal(resolveMobilePhoneSkin("main", useMobilePhoneSkins.getState()).id, "mist-porcelain");

    store.setGlobalSkin("glacier-frost");
    assert.equal(resolveMobilePhoneSkin("main", useMobilePhoneSkins.getState()).id, "glacier-frost");

    store.setAssistantSkin("bot_qa", "midnight-bamboo");
    assert.equal(resolveMobilePhoneSkin("bot_qa", useMobilePhoneSkins.getState()).id, "midnight-bamboo");
    assert.equal(resolveMobilePhoneSkin("main", useMobilePhoneSkins.getState()).id, "glacier-frost");

    store.clearAssistantSkin("bot_qa");
    assert.equal(resolveMobilePhoneSkin("bot_qa", useMobilePhoneSkins.getState()).id, "glacier-frost");
    store.setGlobalSkin(DEFAULT_MOBILE_PHONE_SKIN_ID);
  });

  test("pocketMotion preserves legacy spring keys while defining calibrated morph, panel, and calm wave budgets", () => {
    const src = fs.readFileSync(new URL("../src/theme/pocketMotion.ts", import.meta.url), "utf8");
    for (const token of [
      "press:",
      "snappy:",
      "settle:",
      "pressCard:",
      "pressIcon:",
      "morph: { stiffness: 438.65",
      "panel: { stiffness: 1500",
      "fadeOut: 90",
      "fadeIn: 210",
      "calmDotCycle: 1950",
    ]) {
      assert.ok(src.includes(token), `pocketMotion.ts missing calibrated constant: ${token}`);
    }
  });
});
