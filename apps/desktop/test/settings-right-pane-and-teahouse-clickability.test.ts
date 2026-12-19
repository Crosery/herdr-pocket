import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");

test("Settings right-side buttons are never occluded by macOS titlebar-strip overlay", () => {
  const appCss = readFileSync(path.join(DESKTOP_ROOT, "src/styles/app.css"), "utf8");
  const overlayBlock = /:root\[data-titlebar="overlay"\]:not\(\[data-fullscreen\]\)\s+\.titlebar-strip\s*\{[^}]*\}/.exec(appCss)?.[0] ?? "";
  assert.ok(overlayBlock, "Expected overlay .titlebar-strip rule in app.css");
  const zMatch = /z-index:\s*(\d+)/.exec(overlayBlock);
  assert.ok(zMatch, "Expected z-index inside overlay .titlebar-strip");
  const titlebarZ = Number(zMatch[1]);
  assert.ok(
    titlebarZ < 160,
    `.titlebar-strip z-index (${titlebarZ}) MUST stay below .settings-frame (160) so right-pane buttons remain clickable`,
  );
  assert.match(appCss, /\.titlebar-strip\.is-inert\s*\{[^}]*pointer-events:\s*none/);

  const appTsx = readFileSync(path.join(DESKTOP_ROOT, "src/App.tsx"), "utf8");
  assert.match(appTsx, /overlayStore\.use\(/, "TitlebarStrip must subscribe to overlayStore");
  assert.match(appTsx, /titlebar-strip\$\{inert \? " is-inert" : ""\}/);
  assert.match(appTsx, /data-tauri-drag-region=\{inert \? undefined : true\}/);
});

test("PluginsPane resets right-pane scroll on detail change and never silently drops clicks", () => {
  const pluginsTsx = readFileSync(path.join(DESKTOP_ROOT, "src/views/settings/PluginsPane.tsx"), "utf8");
  assert.match(pluginsTsx, /closest\?\.\("\.sf-body"\)/, "PluginsPane must reset .sf-body scrollTop when switching details");
  assert.match(pluginsTsx, /scrollTo\(\{\s*top:\s*0\s*\}\)/);
  assert.match(pluginsTsx, /暂未关联在线安装包/, "handleInstallPlugin must notify user instead of silent return");
  assert.match(pluginsTsx, /本机服务版本较旧/, "AI Browser skill card must explain older hostd unsupported errors");
});

test("TeaHouse empty DM invite button opens invite modal directly and confirm modal shows animated bridge", () => {
  const teaTsx = readFileSync(path.join(DESKTOP_ROOT, "src/components/TeaHouseSurface.tsx"), "utf8");
  const btnIdx = teaTsx.indexOf('data-testid="tea-dm-empty-jump-invite-btn"');
  assert.ok(btnIdx > 0, "Expected tea-dm-empty-jump-invite-btn in TeaHouseSurface.tsx");
  const btnSlice = teaTsx.slice(btnIdx, btnIdx + 260);
  assert.match(btnSlice, /openTeaInviteModal\("dm"\)/, "Invite button must directly open invite modal");
  assert.doesNotMatch(btnSlice, /scrollIntoView/, "Invite button must NOT use dead scrollIntoView");
  assert.match(teaTsx, /tea-friend-beam/, "Friend confirm card must render dual-avatar animated connection bridge");
});
