import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(DESKTOP_ROOT, "../..");

const OFFICIAL_PRESETS = [
  "xiaoyang-color",
  "xiaoyang-night",
  "kuro-cat",
  "shiba-dev",
  "fox-architect",
  "panda-ops",
] as const;

function assertValidWebp(absPath: string, { expectAnimated }: { expectAnimated?: boolean } = {}): void {
  assert.ok(existsSync(absPath), `Expected WebP asset to exist: ${absPath}`);
  const buf = readFileSync(absPath);
  assert.ok(buf.length > 512, `WebP asset unexpectedly tiny (${buf.length} bytes): ${absPath}`);
  assert.equal(buf.subarray(0, 4).toString("ascii"), "RIFF", `Missing RIFF header: ${absPath}`);
  assert.equal(buf.subarray(8, 12).toString("ascii"), "WEBP", `Missing WEBP header: ${absPath}`);
  const hasAnimChunk = buf.includes(Buffer.from("ANIM", "ascii")) && buf.includes(Buffer.from("ANMF", "ascii"));
  if (expectAnimated === true) {
    assert.equal(hasAnimChunk, true, `Expected looping animated WebP (ANIM/ANMF chunks): ${absPath}`);
  } else if (expectAnimated === false) {
    assert.equal(hasAnimChunk, false, `Expected static single-frame WebP: ${absPath}`);
  }
}

function assertValidFaststartMp4(absPath: string): void {
  assert.ok(existsSync(absPath), `Expected MP4 asset to exist: ${absPath}`);
  const buf = readFileSync(absPath);
  assert.ok(buf.length > 4096, `MP4 asset unexpectedly tiny (${buf.length} bytes): ${absPath}`);
  assert.ok(buf.subarray(0, 32).includes(Buffer.from("ftyp", "ascii")), `Missing MP4 ftyp box: ${absPath}`);
  const moovIdx = buf.indexOf(Buffer.from("moov", "ascii"));
  const mdatIdx = buf.indexOf(Buffer.from("mdat", "ascii"));
  assert.ok(moovIdx > 0 && mdatIdx > 0 && moovIdx < mdatIdx, `MP4 must have faststart (moov before mdat): ${absPath}`);
}

describe("Official 6 Companion Avatars: Pure #FFFFFF Background, Animated WebP + MP4 Coverage & Linux Fallback", () => {
  test("all 6 official presets ship static WebPs, faststart MP4s, and looping animated idle.webp on Desktop & Mobile", () => {
    assertValidWebp(resolve(DESKTOP_ROOT, "public/assets/companions/color-xiaoyang/default.webp"), { expectAnimated: false });
    assertValidWebp(resolve(DESKTOP_ROOT, "public/assets/companions/color-xiaoyang/working.webp"), { expectAnimated: true });
    assertValidWebp(resolve(DESKTOP_ROOT, "public/assets/companions/color-xiaoyang/working-still.webp"), { expectAnimated: false });
    assertValidWebp(resolve(REPO_ROOT, "apps/mobile/assets/companions/color-xiaoyang/default.webp"), { expectAnimated: false });

    for (const preset of OFFICIAL_PRESETS) {
      if (preset !== "xiaoyang-color") {
        assertValidWebp(resolve(DESKTOP_ROOT, `public/assets/avatars/${preset}.webp`), { expectAnimated: false });
        assertValidWebp(resolve(REPO_ROOT, `apps/mobile/assets/companions/posters/${preset}.webp`), { expectAnimated: false });
      }
      // Desktop animated idle.webp (used by chooser/onboarding 6-card grids & Linux <video onError> fallback)
      assertValidWebp(resolve(DESKTOP_ROOT, `public/assets/motion/${preset}/idle.webp`), { expectAnimated: true });

      // All 18 motion MP4s + 18 Mobile animated WebPs
      for (const clip of ["idle", "thinking", "happy"] as const) {
        assertValidFaststartMp4(resolve(DESKTOP_ROOT, `public/assets/motion/${preset}/${clip}.mp4`));
        assertValidWebp(resolve(REPO_ROOT, `apps/mobile/assets/companions/motion/${preset}/${clip}.webp`), {
          expectAnimated: true,
        });
      }
    }
  });

  test("AssistantAvatarChooser animates all 6 official preset tiles via idle.webp on pure #FFFFFF and falls back on <video onError>", () => {
    const chooserSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantAvatarChooser.tsx"), "utf8");
    assert.match(chooserSrc, /motion\/\$\{ch\.id\}\/idle\.webp/);
    assert.match(chooserSrc, /motion\/\$\{character\.id\}\/idle\.webp/);
    assert.match(chooserSrc, /data-animated-tile=/);
    assert.match(chooserSrc, /setVideoFailed\(true\)/);
    assert.match(chooserSrc, /setPreviewVideoFailed\(true\)/);
    assert.match(chooserSrc, /backgroundColor:\s*"#FFFFFF",\s*backgroundImage:\s*"none"/);
  });

  test("AssistantOnboardingModal animates all 6 preset cards with lightweight animated WebP on pure #FFFFFF and handles Linux <video onError>", () => {
    const onbSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantOnboardingModal.tsx"), "utf8");
    assert.match(onbSrc, /const animatedWebpRel = `motion\/\$\{characterId\}\/idle\.webp`/);
    assert.match(onbSrc, /data-motion-webp=\{animatedWebpRel\}/);
    assert.match(onbSrc, /setVideoFailed\(true\)/);
    assert.match(onbSrc, /ONBOARDING_VIDEO_MIN_DIAMETER_PX/);
  });
});
