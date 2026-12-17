import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (
      (url.endsWith(".tsx") || url.endsWith(".ts")) &&
      !url.includes("/node_modules/") &&
      !url.endsWith("assistant-browser-hub-dot-repro.test.ts")
    ) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const React = (await import("react")).default;
const { renderToStaticMarkup } = await import("react-dom/server");
const { BrowserSpacesHub } = await import("../src/components/BrowserSpacesHub.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const shellStoreMod = await import("../src/shell/shellStore.ts");
const { liveStore } = await import("../src/lib/store.ts");

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../..");

const HUB_CSS_PATH = resolve(repoRoot, "apps/desktop/src/styles/browser-hub.css");
const APP_CSS_PATH = resolve(repoRoot, "apps/desktop/src/styles/app.css");
const HUB_TSX_PATH = resolve(repoRoot, "apps/desktop/src/components/BrowserSpacesHub.tsx");
const PURE_STAGE_PATH = resolve(repoRoot, "apps/desktop/src/components/PureAssistantStage.tsx");

test("REPRO-1: BrowserSpacesHub 640px modal with filter seg + multi-host selector must mark dense header & avoid overlapping center title", () => {
  const prevDevices = liveStore.get().devices;
  liveStore.set({
    devices: {
      "host-local": { id: "host-local", name: "家里的 Mac", kind: "host", createdAt: 1, lastSeenAt: 2, online: true },
      "host-remote": { id: "host-remote", name: "云端主机", kind: "host", createdAt: 1, lastSeenAt: 2, online: true },
    },
  });

  try {
    const html = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(BrowserSpacesHub, {
          previewSpaces: [
            {
              hostId: "host-local",
              hostName: "家里的 Mac",
              isLocalHost: true,
              engineKind: "ai",
              space: {
                id: "ai-handoff-1",
                name: "打开云游戏测试页面",
                kind: "agent",
                ownership: "agentHandoff",
                pages: [
                  { label: "p1", title: "页1", url: "https://example.com/1", active: true },
                  { label: "p2", title: "页2", url: "https://example.com/2", active: false },
                ],
              },
            },
          ],
        }),
      ),
    );

    // Exact screenshot scenario: 1 handoff space + 2 hosts -> modalWidth=640px, both filter seg & host select visible
    assert.match(html, /class="bhub-filter-seg"/);
    assert.match(html, /bhub-host-select-trigger/);
    assert.match(
      html,
      /<header class="ego-hub-head"[^>]*data-header-dense="1"/,
      "Dense hub header (filter seg + multi-host selector) must set data-header-dense='1' for non-overlapping container reflow",
    );

    const hubCss = readFileSync(HUB_CSS_PATH, "utf8");
    assert.match(
      hubCss,
      /\.bhub-shell\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*bhub;/s,
      ".bhub-shell must declare container-type: inline-size; container-name: bhub; so compact modals reflow by dialog width instead of window width",
    );
    assert.match(
      hubCss,
      /@container\s+bhub\s*\(max-width:\s*780px\)\s*\{[\s\S]*?\.ego-hub-head\[data-header-dense="1"\]/,
      "Compact dialog container query must reflow dense .ego-hub-head into non-overlapping rows",
    );
    assert.match(
      hubCss,
      /\.ego-hub-left\s*\{[^}]*overflow:\s*hidden;/s,
      ".ego-hub-left must clip overflow in single-row grid mode so it can never bleed over .ego-hub-center",
    );
  } finally {
    liveStore.set({ devices: prevDevices });
  }
});

test("REPRO-2: Clicking a browser space in 私人助理 (assistant mode) opens it directly in the ChatGPT-Dot inline browser rail instead of a dead click", () => {
  const openAssistantInlineBrowser = (shellStoreMod as Record<string, unknown>).openAssistantInlineBrowser as
    | ((target: Record<string, unknown>) => void)
    | undefined;
  const closeAssistantInlineBrowser = (shellStoreMod as Record<string, unknown>).closeAssistantInlineBrowser as
    | (() => void)
    | undefined;

  assert.equal(typeof openAssistantInlineBrowser, "function", "shellStore must export openAssistantInlineBrowser");
  assert.equal(typeof closeAssistantInlineBrowser, "function", "shellStore must export closeAssistantInlineBrowser");

  const prev = shellStoreMod.shellStore.get();
  try {
    shellStoreMod.setWorkbenchMode("assistant");
    assert.equal(shellStoreMod.shellStore.get().workbenchMode, "assistant");

    // 1. Opening an AI browser space from BrowserSpacesHub while in assistant mode mounts inline rail
    openAssistantInlineBrowser!({
      kind: "ai-browser",
      hostId: "host-local",
      spaceId: "ai-handoff-1",
      portalId: "portal-1",
      title: "打开云游戏测试页面",
      fromPip: false,
    });
    const st1 = shellStoreMod.shellStore.get() as unknown as {
      workbenchMode: string;
      assistantInlineBrowser: Record<string, unknown> | null;
    };
    assert.equal(st1.workbenchMode, "assistant", "opening inline browser keeps user in 私人助理");
    assert.equal(st1.assistantInlineBrowser?.kind, "ai-browser");
    assert.equal(st1.assistantInlineBrowser?.spaceId, "ai-handoff-1");

    // 2. Switching directly to a native browser space replaces the inline rail cleanly
    openAssistantInlineBrowser!({
      kind: "native-browser",
      browserSpaceId: "native-sp-1",
      webId: "tab-1",
      url: "https://example.com",
      title: "原生空间",
      fromPip: false,
    });
    const st2 = shellStoreMod.shellStore.get() as unknown as {
      assistantInlineBrowser: Record<string, unknown> | null;
    };
    assert.equal(st2.assistantInlineBrowser?.kind, "native-browser");
    assert.equal(st2.assistantInlineBrowser?.browserSpaceId, "native-sp-1");

    // 3. Closing clears assistantInlineBrowser cleanly
    closeAssistantInlineBrowser!();
    const st3 = shellStoreMod.shellStore.get() as unknown as {
      assistantInlineBrowser: Record<string, unknown> | null;
    };
    assert.equal(st3.assistantInlineBrowser, null);
  } finally {
    shellStoreMod.shellStore.set(prev);
  }

  // Source wiring verification: BrowserSpacesHub must route assistant mode opens/creates into openAssistantInlineBrowser
  const hubSrc = readFileSync(HUB_TSX_PATH, "utf8");
  assert.match(hubSrc, /openAssistantInlineBrowser\(/, "BrowserSpacesHub must route assistant-mode clicks to openAssistantInlineBrowser");
  assert.match(hubSrc, /workbenchMode\s*===\s*"assistant"/, "BrowserSpacesHub must branch on workbenchMode === 'assistant'");
});

test("REPRO-3: PureAssistantStage Dot inline browser supports AI + Native + Portal, smooth Dot motion, popout to work mode, and top-avatar clearance", () => {
  const stageSrc = readFileSync(PURE_STAGE_PATH, "utf8");
  const appCss = readFileSync(APP_CSS_PATH, "utf8");

  // Shared store subscription (not isolated local useState) so BrowserSpacesHub & PiP both open the same Dot rail
  assert.match(stageSrc, /shellStore\.use\(\(s\)\s*=>\s*s\.assistantInlineBrowser\)/);
  assert.match(stageSrc, /<WebPane\b/, "PureAssistantStage inline browser must also render native WebPane spaces");
  assert.match(stageSrc, /<AiBrowserTabPane\b/);
  assert.match(stageSrc, /<PortalTabPane\b/);
  assert.match(stageSrc, /data-testid="assistant-inline-browser-hub-btn"/, "Inline browser header should provide quick switcher back to BrowserSpacesHub");

  // Pop-out to work MUST switch workbenchMode to "work" (previously left user stranded in assistant mode!)
  const popoutBlock = /const popOutInlineBrowserToWork = useCallback\([\s\S]*?\n  \}, \[/.exec(stageSrc)?.[0] ?? "";
  assert.ok(popoutBlock.length > 0, "Expected popOutInlineBrowserToWork callback");
  assert.match(popoutBlock, /setWorkbenchMode\("work"\)/, "popOutInlineBrowserToWork must switch workbenchMode to 'work'");

  // Must NOT auto-close AI/native hub-opened spaces solely because portalStore lacks a portalId entry
  assert.doesNotMatch(
    stageSrc,
    /const assistantPortalExists = portalStore\.use\(\(s\) =>\s*inlineBrowser \? Boolean\(s\.itemsById\[inlineBrowser\.portalId\]\) : false/,
    "PureAssistantStage must not auto-destroy AI/native inline browser spaces that have no portalStore entry",
  );

  // Smooth ChatGPT-Dot entrance/exit motion & top-avatar non-overlap CSS
  assert.match(stageSrc, /data-motion=\{browserPresence\.phase\}/);
  assert.match(
    appCss,
    /\.is-centered-dot \.v3-asst-body > \.v3-asst-inline-browser\[data-motion="entering"\]/,
    "Inline browser must animate entering smoothly like ChatGPT Dot card/drawer",
  );
  assert.match(
    appCss,
    /\.is-centered-dot \.v3-asst-body > \.v3-asst-inline-browser\[data-motion="closing"\]/,
    "Inline browser must animate closing smoothly like ChatGPT Dot card/drawer",
  );

  // Verify split-mode geometry guarantees zero top-avatar collision across 984px..2400px
  assert.match(
    appCss,
    /\.is-centered-dot \.v3-asst-body > \.v3-asst-inline-browser\s*\{[^}]*width:\s*clamp\(420px,\s*calc\(50% - 72px\),\s*700px\)/s,
  );
  for (let stageW = 984; stageW <= 2400; stageW += 40) {
    const browserW = Math.min(700, Math.max(420, stageW * 0.5 - 72));
    const marginRight = 16;
    const browserLeft = stageW - marginRight - browserW;
    const avatarRight = stageW * 0.5 + 44;
    assert.ok(
      browserLeft > avatarRight,
      `Stage ${stageW}px: inline browser left=${browserLeft}px overlaps top avatar right=${avatarRight}px`,
    );
    const chatPaddingRight = Math.min(716, Math.max(436, stageW * 0.5 - 56));
    assert.ok(
      stageW - chatPaddingRight >= 440,
      `Stage ${stageW}px: remaining chat width ${stageW - chatPaddingRight}px < 440px`,
    );
  }
});
