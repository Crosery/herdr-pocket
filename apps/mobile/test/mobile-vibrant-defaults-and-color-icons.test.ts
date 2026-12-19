import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test, { describe } from "node:test";
import { DEFAULT_MOBILE_COMPANION_ID } from "../src/lib/mobileCompanion.ts";

function mobileUrl(rel: string): URL {
  return new URL(`../${rel}`, import.meta.url);
}

describe("Mobile Part A: Full-Color Default Companion & Vibrant Squircle Agent Icons", () => {
  test("mobile defaults to full-color xiaoyang-color in both companion config and settings store", () => {
    assert.equal(DEFAULT_MOBILE_COMPANION_ID, "xiaoyang-color");
    const storeSrc = readFileSync(mobileUrl("src/lib/store.ts"), "utf8");
    assert.match(storeSrc, /companionId:\s*"xiaoyang-color"/);
    const onbSrc = readFileSync(mobileUrl("src/components/MobileAssistantOnboardingModal.tsx"), "utf8");
    assert.match(onbSrc, /useState<MobileCompanionCharacterId>\(DEFAULT_MOBILE_COMPANION_ID\)/);
  });

  test("all Mobile mascot PNGs, anim WebPs, and call WebPs exist on disk with non-empty payloads", () => {
    for (const rel of [
      "assets/mascot/default.png",
      "assets/mascot/hello.png",
      "assets/mascot/waiting.png",
      "assets/mascot/sleepy.png",
      "assets/mascot/yay.png",
      "assets/mascot/anim/idle.png",
      "assets/mascot/anim/tap.png",
      "assets/mascot/anim/working.png",
      "assets/mascot/anim/idle.webp",
      "assets/mascot/anim/tap.webp",
      "assets/mascot/anim/working.webp",
      "assets/mascot/call/idle.webp",
      "assets/mascot/call/connecting.webp",
      "assets/mascot/call/listening.webp",
      "assets/mascot/call/thinking.webp",
      "assets/mascot/call/speaking.webp",
      "assets/mascot/call/muted.webp",
    ]) {
      const u = mobileUrl(rel);
      assert.ok(existsSync(u), `expected mobile mascot/call asset: ${rel}`);
      const raw = readFileSync(u, "utf8");
      assert.ok(raw.length > 100, `expected non-empty asset: ${rel}`);
      if (rel.endsWith(".webp")) {
        assert.ok(raw.startsWith("RIFF") && raw.slice(0, 16).includes("WEBP"), `expected valid WebP header: ${rel}`);
      } else {
        assert.ok(raw.slice(0, 8).includes("PNG"), `expected valid PNG header: ${rel}`);
      }
    }
  });

  test("HarnessAvatar renders tinted squircle badges for default theme and companion uses crisp pure #FFFFFF frames", () => {
    const uiSrc = readFileSync(mobileUrl("src/components/ui.tsx"), "utf8");
    assert.match(uiSrc, /const isOfficialSquircle\s*=/);
    assert.match(uiSrc, /spec\.container === "squircle"/);

    const compSrc = readFileSync(mobileUrl("src/components/MobileLivingCompanion.tsx"), "utf8");
    assert.match(compSrc, /const frameBg = "#FFFFFF";/);
    assert.match(compSrc, /backgroundColor:\s*"#FFFFFF"/);
  });
});
