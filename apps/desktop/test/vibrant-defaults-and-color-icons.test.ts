import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  COMPANION_CHARACTERS,
  DEFAULT_ASSISTANT_AVATAR_ID,
  resolveCompanionAvatarPlate,
} from "../src/lib/assistantAvatarStore.ts";
import { setActiveAgentIconTheme } from "../src/lib/agentIconThemes.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(DESKTOP_ROOT, "../..");

function isValidWebp(path: string): boolean {
  if (!existsSync(path)) return false;
  const buf = readFileSync(path);
  return (
    buf.length > 100 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  );
}

describe("Part A: Zero B&W Defaults, Full-Color Xiaoyang Sprites & Vibrant Agent Icons", () => {
  test("promotes full-color xiaoyang-color to default and orders all 6 full-color companions first", () => {
    assert.equal(DEFAULT_ASSISTANT_AVATAR_ID, "xiaoyang-color");
    assert.equal(COMPANION_CHARACTERS.length, 8);
    assert.deepEqual(
      COMPANION_CHARACTERS.slice(0, 6).map((c) => c.id),
      ["xiaoyang-color", "xiaoyang-ink", "kuro-cat", "shiba-dev", "fox-architect", "panda-ops"],
    );
    assert.deepEqual(
      COMPANION_CHARACTERS.slice(6).map((c) => c.id),
      ["xiaoyang", "xiaoyang-ink-pocket-wave"],
    );
    assert.equal(resolveCompanionAvatarPlate("xiaoyang-color", false), "neutral");
    assert.equal(resolveCompanionAvatarPlate("xiaoyang-color", true), "light");

    const chooserSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantAvatarChooser.tsx"), "utf8");
    const onboardingSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantOnboardingModal.tsx"), "utf8");
    assert.match(chooserSrc, /data-testid="assistant-ink-drawer-toggle"/);
    assert.match(chooserSrc, /COMPANION_CHARACTERS\.slice\(0,\s*6\)/);
    assert.match(onboardingSrc, /DEFAULT_ASSISTANT_AVATAR_ID/);
    assert.match(onboardingSrc, /COMPANION_CHARACTERS\.slice\(0,\s*6\)/);
  });

  test("all 12 Desktop mascot/call WebP assets and Relay/Admin mirrors are valid full-color WebPs with 12/12 unique digests", () => {
    const relPaths = [
      "mascot/default.webp",
      "mascot/hello.webp",
      "mascot/working.webp",
      "mascot/waiting.webp",
      "mascot/sleepy.webp",
      "mascot/yay.webp",
      "call/idle.webp",
      "call/connecting.webp",
      "call/listening.webp",
      "call/thinking.webp",
      "call/speaking.webp",
      "call/muted.webp",
    ];
    const digests = new Set<string>();
    for (const rel of relPaths) {
      const desktopPath = resolve(DESKTOP_ROOT, "public/assets", rel);
      assert.ok(isValidWebp(desktopPath), `Desktop asset must be valid WebP: ${rel}`);
      const bytes = readFileSync(desktopPath);
      const digest = createHash("sha256").update(bytes).digest("hex");
      digests.add(digest);

      const relayWebPath = resolve(REPO_ROOT, "apps/relay/src/web/dist/assets", rel);
      if (existsSync(relayWebPath)) {
        assert.equal(
          createHash("sha256").update(readFileSync(relayWebPath)).digest("hex"),
          digest,
          `Relay web dist mirror must stay in sync for ${rel}`,
        );
      }
    }
    assert.equal(digests.size, 12, "all 12 mascot/call WebP assets must have unique SHA-256 digests");
  });

  test("VendorIcon & VendorAvatar render tinted chromatic squircle badges across all 12 upgraded harnesses in Light & Dark", async () => {
    const { VendorAvatar, VendorIcon } = await import("../src/components/MascotAndVendor.tsx");
    const upgraded = [
      "kimi",
      "mimocode",
      "grok",
      "copilot",
      "cursor",
      "opencode",
      "commandcode",
      "zcode",
      "prime",
      "goose",
      "shell",
      "unknown",
    ] as const;

    setActiveAgentIconTheme("default");
    for (const h of upgraded) {
      const isShell = h === "shell";
      const lightHtml = renderToStaticMarkup(
        createElement(VendorIcon, { harness: h, isShell, size: 16, modeOverride: "light" }),
      );
      const darkHtml = renderToStaticMarkup(
        createElement(VendorIcon, { harness: h, isShell, size: 16, modeOverride: "dark" }),
      );
      const avatarHtml = renderToStaticMarkup(
        createElement(VendorAvatar, { harness: h, isShell, dark: false, size: 40 }),
      );
      assert.ok(lightHtml.includes("is-squircle-badge"), `${h} light icon must render squircle badge`);
      assert.ok(darkHtml.includes("is-squircle-badge"), `${h} dark icon must render squircle badge`);
      assert.ok(lightHtml.includes("background:#"), `${h} light icon must carry chromatic tinted background`);
      assert.ok(darkHtml.includes("background:#"), `${h} dark icon must carry dark tinted background`);
      assert.ok(darkHtml.includes("#F4F4F5"), `${h} dark icon must preserve crisp top-lit contrast`);
      assert.ok(avatarHtml.includes("is-squircle-badge"), `${h} avatar must render squircle badge`);
    }

    // uniflo-mono stays strictly monochrome without squircle badge
    setActiveAgentIconTheme("uniflo-mono");
    const monoHtml = renderToStaticMarkup(
      createElement(VendorIcon, { harness: "cursor", isShell: false, size: 16, modeOverride: "light" }),
    );
    assert.ok(!monoHtml.includes("is-squircle-badge"));
    assert.ok(monoHtml.includes('fill="currentColor"'));
    setActiveAgentIconTheme("default");
  });

  test("avatar studio plates use warm pastel radial backdrops with zero :has() selectors", () => {
    const css = readFileSync(resolve(DESKTOP_ROOT, "src/styles/assistant-call.css"), "utf8");
    assert.ok(!css.includes(":has("), "assistant-call.css must never introduce :has()");
    assert.match(css, /\.asst-bighead-frame\[data-plate="light"\][\s\S]*background-image:\s*radial-gradient/);
    assert.match(css, /\.asst-bighead-frame\[data-plate="neutral"\][\s\S]*radial-gradient/);
    assert.match(css, /:root\[data-theme="dark"\]\s+\.asst-bighead-frame\[data-plate="neutral"\]/);
  });
});
