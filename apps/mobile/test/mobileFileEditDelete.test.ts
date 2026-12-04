/**
 * Hermetic unit & contract tests for Mobile file inline editing & file/folder deletion parity
 * (`apps/mobile/src/components/MobileFileViewer.tsx`).
 */
import assert from "node:assert/strict";
import test from "node:test";

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const LEGACY_SAKURA_PINK_HEXES = [
  "#FF7EA8",
  "#EE5F8E",
  "#FFE3EC",
  "#FFB3C8",
  "#FFEAF2",
  "#F7C8DC",
  "#B8336A",
  "#FF9DBD",
];

async function readMobileFile(relFromTestDir: string): Promise<string> {
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const fsMod = (await import(fsSpec)) as { readFileSync: (p: string, enc: string) => string };
  const urlMod = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  return fsMod.readFileSync(urlMod.fileURLToPath(new URL(relFromTestDir, import.meta.url)), "utf8");
}

test("MobileFileViewer.tsx implements workspace-relative edit/save with conflict & discard guards plus delete confirmation", async () => {
  const src = await readMobileFile("../src/components/MobileFileViewer.tsx");

  assert.ok(/call\(agent\.deviceId,\s*"files\.write"/.test(src), "must call files.write RPC");
  assert.ok(/call\(agent\.deviceId,\s*"files\.delete"/.test(src), "must call files.delete RPC");

  assert.ok(/expectedMtime:\s*slice\.mtime/.test(src), "must send expectedMtime on normal save");
  assert.ok(/code\s*===\s*"conflict"/.test(src), "must detect conflict error code");
  assert.ok(/title="文件已被外部修改"/.test(src), "must show conflict PocketDialog");
  assert.ok(/重新加载最新内容/.test(src), "must offer reload latest on conflict");
  assert.ok(/强制覆盖保存/.test(src), "must offer force overwrite on conflict");

  assert.ok(/title="放弃未保存的修改？"/.test(src), "must guard unsaved dirty changes");
  assert.ok(/未保存/.test(src), "must show dirty badge while editing");

  assert.ok(/PocketActionSheet/.test(src), "must use PocketActionSheet for entry actions");
  assert.ok(/PocketDialog/.test(src), "must use PocketDialog for delete/conflict/discard confirms");
  assert.ok(
    /将递归删除该文件夹及其内全部内容，此操作不可撤销/.test(src),
    "must warn before recursive folder delete",
  );
  assert.ok(/===\s*"\.git"/.test(src), "must guard .git from deletion in UI");
  assert.ok(/FILES_LIMITS\.writeMax/.test(src), "must enforce FILES_LIMITS.writeMax");

  assert.equal(EMOJI_RE.test(src), false, "MobileFileViewer.tsx must contain zero emojis");
  assert.equal(/\bAlert\.alert\s*\(/.test(src), false, "Use PocketDialog instead of native Alert.alert");
  const upper = src.toUpperCase();
  for (const hex of LEGACY_SAKURA_PINK_HEXES) {
    assert.equal(upper.includes(hex), false, `MobileFileViewer.tsx must not contain legacy pink ${hex}`);
  }
});

test("MobileFileViewer helper contracts: resolveMobileWorkspaceRelPath & canEditMobileFile enforce workspace & 5MB bounds", async () => {
  const src = await readMobileFile("../src/components/MobileFileViewer.tsx");

  assert.ok(/export function resolveMobileWorkspaceRelPath\(/.test(src));
  assert.ok(/export function canEditMobileFile\(/.test(src));
  assert.ok(/function hasGitPathSegment\(/.test(src));
  assert.ok(/if \(isAbsOrHomeLike\(normRaw\)\)/.test(src));
  assert.ok(/includes\("\.\."\)/.test(src));
  assert.ok(/input\.slice\.binary\s*\|\|\s*\(input\.slice\.kind\s*&&\s*input\.slice\.kind\s*!==\s*"text"\)/.test(src));
  assert.ok(/input\.slice\.truncated\s*\|\|\s*Boolean\(input\.loadNotice\)/.test(src));
  assert.ok(/utf8ByteCount\(input\.fullText\)\s*<=\s*FILES_LIMITS\.writeMax/.test(src));
});
