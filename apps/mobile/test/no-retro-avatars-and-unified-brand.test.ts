import assert from "node:assert/strict";
import test from "node:test";
import { TEA_PROFILE_AVATAR_IDS, createDefaultLiveAvatarRig, isLiveAvatarId } from "../../../packages/protocol/src/index.ts";
import {
  DEFAULT_MOBILE_COMPANION_ID,
  MOBILE_COMPANION_CHARACTERS,
  MOBILE_COMPANION_CHARACTER_IDS,
  MOBILE_COMPANION_MOODS,
  normalizeMobileCompanionId,
  resolveMobileCompanionCharacter,
  resolveMobileCompanionMotionPath,
  resolveMobileCompanionPosterPath,
} from "../src/lib/mobileCompanion.ts";

interface FsLike {
  existsSync(path: string): boolean;
  readFileSync(path: string, enc: "utf8"): string;
  readdirSync(path: string, opts: { withFileTypes: true }): Array<{ name: string; isDirectory(): boolean }>;
  statSync(path: string): { size: number };
}

interface PathLike {
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
}

async function loadNodeBuiltins(): Promise<{ fs: FsLike; path: PathLike }> {
  const fsId = "node:fs";
  const pathId = "node:path";
  const fs = (await import(fsId)) as unknown as FsLike;
  const path = (await import(pathId)) as unknown as PathLike;
  return { fs, path };
}

function walkFiles(fs: FsLike, path: PathLike, dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(fs, path, full, acc);
    else acc.push(full);
  }
  return acc;
}

test("Mobile P0: zero xiaoyang-ink*, xiaoyang-pocket*, or xiaoyang-mono.png assets exist and only 6 full-color companions remain", async () => {
  const { fs, path } = await loadNodeBuiltins();
  const mobileRoot = path.resolve(new URL("..", import.meta.url).pathname);
  const mobileAssets = path.resolve(mobileRoot, "assets");

  const forbidden = walkFiles(fs, path, mobileAssets).filter((p) =>
    /(?:xiaoyang-ink|xiaoyang-mono|xiaoyang-pocket)/i.test(p),
  );
  assert.deepEqual(forbidden, [], `Retired monochrome assets must not exist in Mobile: ${forbidden.join(", ")}`);

  const expectedIds = [
    "xiaoyang-color",
    "xiaoyang-night",
    "kuro-cat",
    "shiba-dev",
    "fox-architect",
    "panda-ops",
  ];
  assert.deepEqual([...MOBILE_COMPANION_CHARACTER_IDS], expectedIds);
  assert.deepEqual(MOBILE_COMPANION_CHARACTERS.map((c) => c.id), expectedIds);
  assert.deepEqual([...TEA_PROFILE_AVATAR_IDS], expectedIds);
  assert.equal(DEFAULT_MOBILE_COMPANION_ID, "xiaoyang-color");

  for (const ch of MOBILE_COMPANION_CHARACTERS) {
    for (const mood of MOBILE_COMPANION_MOODS) {
      const poster = resolveMobileCompanionPosterPath(ch.id, mood);
      const motion = resolveMobileCompanionMotionPath(ch.id, mood);
      assert.equal(fs.existsSync(path.resolve(mobileAssets, "companions", poster)), true, `missing mobile poster ${poster}`);
      assert.equal(fs.existsSync(path.resolve(mobileAssets, "companions", motion)), true, `missing mobile motion ${motion}`);
    }
  }
});

test("Mobile P0: legacy monochrome IDs migrate cleanly to 1st default full-color lamb (xiaoyang-color)", () => {
  for (const legacy of [
    "xiaoyang",
    "xiaoyang-ink",
    "xiaoyang-pocket",
    "xiaoyang-ink-pocket-wave",
    "xiaoyang-ink-pocket-peek",
    "xiaoyang-ink-pocket-cheer",
    "xiaoyang-ink-browser",
  ]) {
    assert.equal(normalizeMobileCompanionId(legacy), "xiaoyang-color");
    assert.equal(resolveMobileCompanionCharacter(legacy).id, "xiaoyang-color");
    assert.equal(resolveMobileCompanionPosterPath(legacy, "idle"), "color-xiaoyang/default.webp");
    assert.equal(resolveMobileCompanionMotionPath(legacy, "thinking"), "motion/xiaoyang-color/thinking.webp");
  }
});

test("Mobile P0: 3 full-color plugin avatars exist and ProductBrandAvatar follows official & Live2D DIY rig on pure white", async () => {
  const { fs, path } = await loadNodeBuiltins();
  const mobileRoot = path.resolve(new URL("..", import.meta.url).pathname);
  const mobileAssets = path.resolve(mobileRoot, "assets");

  for (const name of ["ai-browser.webp", "opencu.webp", "action-chain.webp"]) {
    const full = path.resolve(mobileAssets, "plugins", name);
    assert.equal(fs.existsSync(full), true, `missing mobile plugin avatar: plugins/${name}`);
    const size = fs.statSync(full).size;
    assert.ok(size > 1_000 && size <= 45 * 1024, `mobile plugins/${name} size ${size}B out of range`);
  }

  const brandSrc = fs.readFileSync(path.resolve(mobileRoot, "src/components/ProductBrandAvatar.tsx"), "utf8");
  assert.ok(brandSrc.includes('backgroundColor: "#FFFFFF"'), "Mobile ProductBrandAvatar must use pure #FFFFFF background");
  assert.ok(brandSrc.includes("isLiveAvatarId"), "Mobile ProductBrandAvatar must follow active Live2D DIY rig");
  const mascotSrc = fs.readFileSync(path.resolve(mobileRoot, "src/components/Mascot.tsx"), "utf8");
  assert.equal(mascotSrc.includes("xiaoyang-mono.png"), false, "Mascot.tsx must not reference deleted xiaoyang-mono.png");

  const rig = createDefaultLiveAvatarRig("cloud-lamb");
  assert.equal(isLiveAvatarId(rig.id), true);
});
