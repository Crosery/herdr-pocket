/**
 * Permanent deterministic regression & layout-budget suite for v0.3.3 Extensions / Plugins card cleanup.
 *
 * Covers image-45.png root causes end-to-end:
 *   B-330-01: Zero overflowing inline AI Browser CLI banner / mystery (×) button; upgraded AI Browser 详情 modal
 *   B-330-02: Max 2 compact badges per card (category + consolidated status), zero nested .ext-plugin-upstream box,
 *             clean single-line borderless upstream link, 2-line uniform description & clean OpenCU fallback copy
 *   B-330-03: Clean 1-row .ext-plugin-foot action bar, compact 26px controls, CSS overflow containment & stretch parity
 *   B-330-04: Zero native OS primitives / emojis, full AI Browser & OpenCU 详情 modals, untouched hrpOptional.ts
 *
 * Paired ledger: `tests/bugs/v033-plugins-card-layout-bugs.md`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/v033-plugins-card-layout-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DESKTOP_PKG_URL = new URL("../../apps/desktop/package.json", import.meta.url);
const PROTOCOL_ENTRY_URL = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
const THIS_FILE_URL = import.meta.url;

const desktopRequire = createRequire(DESKTOP_PKG_URL);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTOCOL_ENTRY_URL, context);
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const candidate = new URL(base.href + suffix);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL.href });
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (
      (url.endsWith(".tsx") || url.endsWith(".ts")) &&
      !url.includes("/node_modules/") &&
      url !== THIS_FILE_URL
    ) {
      const filePath = fileURLToPath(url);
      const sourceText = readFileSync(filePath, "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: filePath,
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

// Minimal browser-like storage shim for SSR rendering of PluginsPane in Node
const memoryStorage = new Map<string, string>();
if (typeof globalThis.localStorage === "undefined") {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => memoryStorage.get(k) ?? null,
      setItem: (k: string, v: string) => void memoryStorage.set(k, v),
      removeItem: (k: string) => void memoryStorage.delete(k),
      clear: () => void memoryStorage.clear(),
      get length() {
        return memoryStorage.size;
      },
      key: (i: number) => Array.from(memoryStorage.keys())[i] ?? null,
    },
  });
}

const React = (await import("react")) as typeof import("react");
const { renderToStaticMarkup } = (await import("react-dom/server")) as typeof import("react-dom/server");
const { ToastProvider } = await import("../../apps/desktop/src/components/PocketUI.tsx");
const { clientConfigStore } = await import("../../apps/desktop/src/lib/config.ts");
const extensions = await import("../../apps/desktop/src/lib/extensions.ts");
const hrpOptional = await import("../../apps/desktop/src/lib/hrpOptional.ts");
const { PluginsPane } = await import("../../apps/desktop/src/views/settings/PluginsPane.tsx");

function readRepo(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../${relPath}`, import.meta.url)), "utf8");
}

function extractPluginCardsHtml(html: string): string[] {
  const cards: string[] = [];
  const re = /<article\b[^>]*class="[^"]*ext-plugin-card[^"]*"[^>]*>[\s\S]*?<\/article>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    cards.push(m[0]);
  }
  return cards;
}

function extractCssRuleBlock(css: string, selectorPrefix: string): string {
  const escaped = selectorPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`);
  return re.exec(css)?.[1] ?? "";
}

function renderPluginsTab(opts: { aiBrowser: boolean; computerUse: boolean; embedded?: boolean }): string {
  const prev = clientConfigStore.get();
  clientConfigStore.set({
    ...prev,
    config: {
      ...prev.config,
      plugins: {
        ...prev.config.plugins,
        aiBrowser: opts.aiBrowser,
        computerUse: opts.computerUse,
      },
    },
  });
  try {
    return renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(PluginsPane, { initialTab: "plugins", embedded: opts.embedded ?? false }),
      ),
    );
  } finally {
    clientConfigStore.set(prev);
  }
}

describe("B-330-01: Zero overflowing inline AI Browser CLI banner / mystery (×) button & upgraded 详情 modal", () => {
  test("PluginsPane removes inline CLI hint banner, dismiss state, and mystery (×) while preserving hrpOptional.ts", () => {
    const src = readRepo("apps/desktop/src/views/settings/PluginsPane.tsx");

    // Inline dismissable CLI banner and obsolete dismiss controls must be gone from PluginsPane
    assert.doesNotMatch(src, /shouldShowAiBrowserCliHelper/, "PluginsPane must not render inline dismissable CLI banner");
    assert.doesNotMatch(src, /cliHintDismissed/, "PluginsPane must remove obsolete cliHintDismissed state");
    assert.doesNotMatch(src, /handleDismissCliHint/, "PluginsPane must remove obsolete handleDismissCliHint handler");
    assert.doesNotMatch(src, /dismissAiBrowserCliHint/, "PluginsPane must not call dismissAiBrowserCliHint");
    assert.doesNotMatch(src, /isAiBrowserCliHintDismissed/, "PluginsPane must not call isAiBrowserCliHintDismissed");
    assert.doesNotMatch(src, /不再提示/, "PluginsPane must not show confusing '不再提示' button in card or modal");
    assert.doesNotMatch(src, /<X\s+size=/, "PluginsPane must not render mystery (×) icon inside plugin cards");
    assert.doesNotMatch(src, /查看命令/, "PluginsPane must replace inline '查看命令' banner with card '详情' button");

    // Upgraded AI Browser 详情 modal (cliModalOpen) must keep CEF status, AI_BROWSER_HRP_SNIPPETS, and machines jump
    assert.match(src, /openSettingsFrame\("machines"\)/, "AI Browser 详情 modal must preserve jump to machines CLI/Skill settings");
    assert.match(src, /AI_BROWSER_HRP_SNIPPETS/, "AI Browser 详情 modal must preserve copyable hrp CLI snippets");
    assert.match(src, /setCliModalOpen\(true\)/, "AI Browser card 详情 button must open cliModalOpen");

    // hrpOptional.ts itself remains 100% untouched for protected unit tests
    assert.equal(typeof hrpOptional.dismissAiBrowserCliHint, "function");
    assert.equal(typeof hrpOptional.isAiBrowserCliHintDismissed, "function");
    assert.equal(typeof hrpOptional.resetAiBrowserCliHint, "function");
    assert.equal(typeof hrpOptional.shouldShowAiBrowserCliHelper, "function");
    assert.ok(Array.isArray(hrpOptional.AI_BROWSER_HRP_SNIPPETS) && hrpOptional.AI_BROWSER_HRP_SNIPPETS.length >= 4);
  });

  test("SSR rendered installed AI Browser card contains zero inline CLI banner or mystery (×) button", () => {
    const html = renderPluginsTab({ aiBrowser: true, computerUse: true });
    const cards = extractPluginCardsHtml(html);
    assert.ok(cards.length >= 2, `expected at least 2 plugin cards, got ${cards.length}`);

    for (const card of cards) {
      assert.doesNotMatch(card, /不再提示/, "rendered card must never include dismissable '不再提示' button");
      assert.doesNotMatch(card, /查看命令/, "rendered card must never include inline '查看命令' button");
      assert.doesNotMatch(card, /前往 CLI 与 Skill 设置/, "rendered card must never inline the wide CLI settings button");
    }

    const aiCard = cards.find((c) => c.includes("AI 浏览器"));
    assert.ok(aiCard, "expected rendered AI Browser card");
    assert.match(aiCard, /role="switch"/, "installed AI Browser card must render PocketSwitch");
    assert.match(aiCard, />打开</, "enabled installed AI Browser card must render 打开 button");
    assert.match(aiCard, />详情</, "installed AI Browser card must render 详情 button");
    assert.match(aiCard, /ext-plugin-uninstall-btn/, "installed AI Browser card must render compact uninstall icon button");
  });
});

describe("B-330-02: Max 2 compact badges per card, borderless upstream link & clean OpenCU description", () => {
  test("SSR rendered cards never exceed 2 .pk-badge pills and never render .ext-plugin-upstream copyright box", () => {
    for (const state of [
      { aiBrowser: false, computerUse: false },
      { aiBrowser: true, computerUse: true },
      { aiBrowser: true, computerUse: false, embedded: true },
    ]) {
      const html = renderPluginsTab(state);
      const cards = extractPluginCardsHtml(html);
      assert.ok(cards.length >= 1, "expected rendered plugin cards");

      for (const card of cards) {
        const badgeMatches = card.match(/class="[^"]*\bpk-badge\b[^"]*"/g) ?? [];
        assert.ok(
          badgeMatches.length >= 1 && badgeMatches.length <= 2,
          `each plugin card must render 1..2 compact badges, found ${badgeMatches.length} in: ${card}`,
        );
        assert.doesNotMatch(
          card,
          /class="[^"]*\bpk-badge\b[^"]*"[^>]*>[^<]*Powered by/,
          "Powered by attribution must NOT be rendered as an overflowing .pk-badge pill",
        );
        assert.doesNotMatch(
          card,
          /class="[^"]*\bext-plugin-upstream(?:\s|")/,
          "nested bordered .ext-plugin-upstream box must be removed from plugin cards",
        );
        assert.doesNotMatch(
          card,
          /Copyright \(c\) 2026 OpenCU contributors/,
          "full copyright notice belongs in cuModalOpen, not duplicated inside the compact card body",
        );
      }

      const cuCard = cards.find((c) => c.includes("OpenCU"));
      assert.ok(cuCard, "expected rendered OpenCU card");
      assert.match(
        cuCard,
        /<button[^>]*type="button"[^>]*class="[^"]*\bext-plugin-upstream-link\b[^"]*"[^>]*>[\s\S]*?Powered by Daily-AC\/opencu · MIT/,
        "OpenCU card must render subtle single-line borderless Powered by Daily-AC/opencu · MIT link",
      );
    }
  });

  test("resolvePluginCardStatusBadge consolidates status to at most 1 short badge across all runtime states & fuzz cases", () => {
    assert.equal(
      typeof (extensions as Record<string, unknown>).resolvePluginCardStatusBadge,
      "function",
      "extensions.ts must export resolvePluginCardStatusBadge",
    );
    const resolveBadge = (extensions as typeof extensions & {
      resolvePluginCardStatusBadge: (
        item: Pick<extensions.PluginMarketplaceItem, "id" | "capability" | "installed" | "source">,
        runtime?: {
          cefStatus?: { installed: boolean; running: boolean; needsUpdate?: boolean } | null;
          cuStatus?: { supported: boolean; installed: boolean; version?: string | null } | null;
        },
      ) => { tone: string; label: string } | null;
    }).resolvePluginCardStatusBadge;

    const aiItem = { id: "ai-browser", capability: { pocketPluginId: "ai-browser" as const }, installed: true, source: "store" as const };
    const cuItem = { id: "computer-use", capability: { pocketPluginId: "computer-use" as const }, installed: true, source: "store" as const };
    const otherItem = { id: "custom-webhook", installed: true, source: "local" as const };

    // AI Browser precedence: needsUpdate > running > installed > fallback installed
    assert.deepEqual(
      resolveBadge(aiItem, { cefStatus: { installed: true, running: true, needsUpdate: true } }),
      { tone: "warn", label: "内核需更新" },
    );
    assert.deepEqual(
      resolveBadge(aiItem, { cefStatus: { installed: true, running: true, needsUpdate: false } }),
      { tone: "mint", label: "CEF 运行中" },
    );
    assert.deepEqual(
      resolveBadge(aiItem, { cefStatus: { installed: true, running: false, needsUpdate: false } }),
      { tone: "sky", label: "CEF 就绪" },
    );
    assert.deepEqual(
      resolveBadge(aiItem, { cefStatus: null }),
      { tone: "mint", label: "已安装" },
    );
    assert.equal(
      resolveBadge({ ...aiItem, installed: false }, { cefStatus: { installed: false, running: false } }),
      null,
    );

    // OpenCU precedence: unsupported > installed(version) > installed(no version) > awaiting runtime > fallback installed
    assert.deepEqual(
      resolveBadge(cuItem, { cuStatus: { supported: false, installed: false, version: null } }),
      { tone: "warn", label: "平台不支持" },
    );
    assert.deepEqual(
      resolveBadge(cuItem, { cuStatus: { supported: true, installed: true, version: "0.9.2" } }),
      { tone: "mint", label: "v0.9.2 就绪" },
    );
    assert.deepEqual(
      resolveBadge(cuItem, { cuStatus: { supported: true, installed: true, version: "v0.9.2" } }),
      { tone: "mint", label: "v0.9.2 就绪" },
    );
    assert.deepEqual(
      resolveBadge(cuItem, { cuStatus: { supported: true, installed: true, version: "" } }),
      { tone: "mint", label: "运行时就绪" },
    );
    assert.deepEqual(
      resolveBadge(cuItem, { cuStatus: { supported: true, installed: false } }),
      { tone: "neutral", label: "待装运行时" },
    );
    assert.deepEqual(
      resolveBadge(cuItem, { cuStatus: null }),
      { tone: "mint", label: "已安装" },
    );
    assert.equal(
      resolveBadge({ ...cuItem, installed: false }, { cuStatus: { supported: true, installed: false } }),
      null,
    );

    // Other plugins
    assert.deepEqual(resolveBadge(otherItem), { tone: "mint", label: "本地" });
    assert.deepEqual(resolveBadge({ ...otherItem, source: "store" }), { tone: "mint", label: "已安装" });
    assert.equal(resolveBadge({ ...otherItem, installed: false }), null);

    // Exhaustive state-matrix stress: badge label is always non-empty, single-line, and never contains Powered by
    const versions = [undefined, null, "", "   ", "0.9.2", "v1.2.3-rc.1", "99.99.99"];
    for (const installed of [false, true]) {
      for (const source of ["store", "local"] as const) {
        for (const supported of [false, true]) {
          for (const rtInstalled of [false, true]) {
            for (const version of versions) {
              const b = resolveBadge(
                { ...cuItem, installed, source },
                { cuStatus: { supported, installed: rtInstalled, version } },
              );
              if (b) {
                assert.ok(b.label.length > 0 && !b.label.includes("\n"));
                assert.doesNotMatch(b.label, /Powered by|vv\d/i);
              }
            }
          }
        }
      }
    }
  });

  test("buildComputerUseFallbackItem removes redundant '基于 Daily-AC/opencu (MIT) 的' prefix while keeping all contracts", () => {
    const fallback = extensions.buildComputerUseFallbackItem(true);
    assert.equal(fallback.id, "computer-use");
    assert.equal(fallback.icon, "monitor");
    assert.equal(fallback.capability?.pocketPluginId, "computer-use");
    assert.equal(fallback.upstream?.name, "Daily-AC/opencu");
    assert.equal(fallback.upstream?.repoUrl, "https://github.com/Daily-AC/opencu");
    assert.equal(fallback.upstream?.license, "MIT");
    assert.doesNotMatch(
      fallback.descriptionZh,
      /^基于\s*Daily-AC\/opencu/,
      "fallback descriptionZh should not repeat '基于 Daily-AC/opencu (MIT) 的' since upstream link sits directly below",
    );
    assert.ok(fallback.descriptionZh.length >= 16, "fallback descriptionZh must remain informative");
  });
});

describe("B-330-03: Clean 1-row .ext-plugin-foot action bar, CSS containment & viewport layout budget", () => {
  test("Installed OpenCU card keeps footer clean (no inline 更新 OpenCU 运行时 or 环境诊断 bloat) while cuModalOpen keeps full controls", () => {
    const html = renderPluginsTab({ aiBrowser: true, computerUse: true });
    const cards = extractPluginCardsHtml(html);
    const cuCard = cards.find((c) => c.includes("OpenCU"));
    assert.ok(cuCard, "expected installed OpenCU card");

    assert.match(cuCard, /role="switch"/, "installed OpenCU card must show PocketSwitch");
    assert.match(cuCard, /class="[^"]*\bext-plugin-foot-actions\b[^"]*"/, "footer must group right-aligned actions in .ext-plugin-foot-actions");
    assert.match(cuCard, />详情</, "OpenCU card must include 详情 button");
    assert.match(cuCard, /ext-plugin-uninstall-btn/, "OpenCU card must use compact Trash2 PocketIconButton for uninstall");
    assert.doesNotMatch(cuCard, /更新 OpenCU 运行时/, "card footer must not bloat with '更新 OpenCU 运行时' (belongs in cuModalOpen)");
    assert.doesNotMatch(cuCard, /环境诊断/, "card footer must not bloat with '环境诊断' (belongs in cuModalOpen)");
    assert.doesNotMatch(cuCard, />卸载</, "installed plugin cards must use compact icon-only uninstall button rather than wide text '卸载' button");

    // Meanwhile cuModalOpen in PluginsPane.tsx still preserves full runtime actions, doctor diagnostics, and copyright
    const src = readRepo("apps/desktop/src/views/settings/PluginsPane.tsx");
    assert.match(src, /安装 OpenCU 运行时/);
    assert.match(src, /环境诊断/);
    assert.match(src, /OPENCU_UPSTREAM\.copyright/);
    assert.match(src, /openExternalUrl\(OPENCU_UPSTREAM\.repoUrl\)/);
  });

  test("theme-store.css enforces responsive grid, overflow containment, 2-line uniform desc, borderless upstream link & 26px footer controls", () => {
    const css = readRepo("apps/desktop/src/styles/theme-store.css");

    // 1. Grid uses min(100%, 268px) and stretches cards to equal row height
    const gridRule = extractCssRuleBlock(css, ".ext-plugin-grid");
    assert.match(gridRule, /minmax\(min\(100%,\s*268px\),\s*1fr\)/, ".ext-plugin-grid must prevent narrow-viewport overflow with min(100%, 268px)");
    assert.match(gridRule, /align-items:\s*stretch;/, ".ext-plugin-grid must stretch sibling cards to equal height");

    // 2. Card clips overflow and has consistent padding
    const cardRule = extractCssRuleBlock(css, ".ext-plugin-card");
    assert.match(cardRule, /overflow:\s*hidden;/, ".ext-plugin-card must enforce overflow: hidden");
    assert.match(cardRule, /min-width:\s*0;/, ".ext-plugin-card must enforce min-width: 0");
    assert.match(cardRule, /padding:\s*13px\s+14px;/, ".ext-plugin-card must use 13px 14px padding");

    // 3. Badges never exceed card width and truncate cleanly
    const tsBadgesRule = extractCssRuleBlock(css, ".ts-card-badges");
    assert.match(tsBadgesRule, /max-width:\s*100%;/, ".ts-card-badges must bound max-width: 100%");
    const cardBadgeRule = extractCssRuleBlock(css, ".ext-plugin-card .pk-badge");
    assert.match(cardBadgeRule, /max-width:\s*100%;/, "plugin card .pk-badge must bound max-width: 100%");
    assert.match(cardBadgeRule, /overflow:\s*hidden;/, "plugin card .pk-badge must hide overflow");
    assert.match(cardBadgeRule, /text-overflow:\s*ellipsis;/, "plugin card .pk-badge must apply ellipsis on extreme text");

    // 4. 2-line uniform description
    const descRule = extractCssRuleBlock(css, ".ext-plugin-desc");
    assert.match(descRule, /-webkit-line-clamp:\s*2;/, ".ext-plugin-desc must clamp at 2 lines (not 1)");
    assert.match(descRule, /line-height:\s*1\.5;/, ".ext-plugin-desc must set line-height: 1.5");
    assert.match(descRule, /min-height:\s*calc\(1\.5em\s*\*\s*2\);/, ".ext-plugin-desc must reserve 2-line min-height for row alignment");

    // 5. Obsolete bordered .ext-plugin-upstream box deleted; borderless .ext-plugin-upstream-link added
    assert.doesNotMatch(css, /\.ext-plugin-upstream\s*\{/, "obsolete .ext-plugin-upstream box rule must be removed");
    assert.doesNotMatch(css, /\.ext-plugin-upstream-copy\s*\{/, "obsolete .ext-plugin-upstream-copy rule must be removed");
    const linkRule = extractCssRuleBlock(css, ".ext-plugin-upstream-link");
    assert.match(linkRule, /background:\s*transparent;/, ".ext-plugin-upstream-link must be borderless/transparent (no default gray button)");
    assert.match(linkRule, /border:\s*0;/, ".ext-plugin-upstream-link must have border: 0");
    assert.match(linkRule, /max-width:\s*100%;/, ".ext-plugin-upstream-link must clamp to card width");

    // 6. Footer divider, margin-top: auto & compact 26px buttons beating .settings-frame .pk-btn.sm (0,3,0)
    const footRule = extractCssRuleBlock(css, ".ext-plugin-foot");
    assert.match(footRule, /margin-top:\s*auto;/, ".ext-plugin-foot must stick to card bottom");
    assert.match(footRule, /border-top:\s*1px\s+solid\s+var\(--divider\);/, ".ext-plugin-foot must show subtle top divider");
    const footActionsRule = extractCssRuleBlock(css, ".ext-plugin-foot-actions");
    assert.match(footActionsRule, /margin-left:\s*auto;/, ".ext-plugin-foot-actions must right-align action group");
    const footBtnRule = extractCssRuleBlock(css, ".ext-plugin-card .ext-plugin-foot .pk-btn.sm");
    assert.match(footBtnRule, /height:\s*26px;/, "plugin footer .pk-btn.sm must use compact 26px height with (0,4,0) specificity");
    const footIconRule = extractCssRuleBlock(css, ".ext-plugin-card .ext-plugin-foot .pk-icon-btn.sm");
    assert.match(footIconRule, /width:\s*26px;/, "plugin footer .pk-icon-btn.sm must use compact 26px width");
    assert.match(footIconRule, /height:\s*26px;/, "plugin footer .pk-icon-btn.sm must use compact 26px height");

    // 7. Protected CSS contracts remain untouched
    const mq1199 = /@media\s*\(max-width:\s*1199px\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    assert.match(mq1199, /\.ts-active-select\s*\{[^}]*width:\s*170px;/);
    assert.match(mq1199, /\.ts-active-control\s*\{[^}]*gap:\s*6px;/);
    assert.match(mq1199, /\.settings-frame\s+\.ts-active-control\s+\.pk-btn\.sm\.ts-active-more-btn\s*\{[^}]*padding:\s*0\s+9px;[^}]*height:\s*32px;/);
    assert.match(css, /\.ext-mkt-head\s+\.segmented\s*\{[^}]*max-width:\s*100%;[^}]*overflow-x:\s*auto;/);
    assert.match(css, /\.file-type-icon\s*\{[^}]*display:\s*inline-block;/);
  });
});

describe("B-330-04: UI guardrails (zero native OS controls, zero emojis) & protected PluginsPane contracts", () => {
  test("PluginsPane obeys UI component rules with zero native selects/checkboxes/dialogs and zero emojis", () => {
    const src = readRepo("apps/desktop/src/views/settings/PluginsPane.tsx");
    assert.doesNotMatch(src, /<(?:select|option)\b/, "PluginsPane must never use native <select>/<option>");
    assert.doesNotMatch(
      src,
      /<input\b[^>]*\btype\s*=\s*["'](?:checkbox|radio|range|color|date)["']/,
      "PluginsPane must never use native OS checkbox/radio/range/color/date",
    );
    assert.doesNotMatch(src, /\bwindow\.(?:confirm|alert|prompt)\s*\(/, "PluginsPane must never use native confirm/alert/prompt");
    assert.doesNotMatch(src, /\p{Extended_Pictographic}/u, "PluginsPane must follow the zero-emoji UI rule");
  });
});
