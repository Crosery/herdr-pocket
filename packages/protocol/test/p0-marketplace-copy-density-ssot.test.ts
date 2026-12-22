/**
 * Permanent P0 SSOT Regression Suite (`TICK-B8-RENAME-TRIM`):
 * Extension Marketplace Copy-Density Budgets, Manifest Parity & External Brand Lock.
 *
 * Iterates every structured protocol/manifest data source (zero `.tsx` `readFileSync`) to guarantee:
 * 1. Centralized semantic budget constants are exported from `@herdr-pocket/protocol`.
 * 2. Every official plugin, manifest, theme preset, and icon theme respects grapheme & visual-width ceilings.
 * 3. `sticker-studio` keeps crisp `summaryZh` ("制作与复用个人表情包") so dependency UI renders "联动 AI 生图" once.
 * 4. Zero retired navigation/feature terms and zero external product references (including Linear / Raycast / VS Code / Atom).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ACTION_CHAIN_PLUGIN_PACK,
  ALL_ASSISTANT_PLUGIN_IDS,
  BUILTIN_AGENT_ICON_THEMES,
  MARKETPLACE_CARD_DESC_MAX_GRAPHEMES,
  MARKETPLACE_CARD_HEIGHT_TOLERANCE_PX,
  MARKETPLACE_CARD_MAX_BADGES,
  MARKETPLACE_CARD_TITLE_MAX_GRAPHEMES,
  MARKETPLACE_CARD_WIDTH_TOLERANCE_PX,
  MARKETPLACE_GRID_DESKTOP_COLUMNS,
  MARKETPLACE_SECTION_INTRO_MAX_GRAPHEMES,
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
  PLUGIN_AUDIENCE_META,
} from "../src/index.ts";
import { BUILTIN_THEME_JSON } from "../src/themePresets.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function graphemeCount(text: string): number {
  return [...GRAPHEME_SEGMENTER.segment(text)].length;
}

/** CJK full-width glyph = 1 unit; ASCII half-width char = 0.5 unit (matching single-line card title layout). */
function cjkVisualWidth(text: string): number {
  let units = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
    units += /[\u0000-\u00ff]/.test(segment) ? 0.5 : 1;
  }
  return Math.ceil(units);
}

const RETIRED_WORDS_RE = /\u8336\u8bdd\u4f1a|\u793e\u4ea4\u8d26\u53f7|\u8336\u53cb|\u8336\u684c|\u8fde\u63a5\u5668|\u5b9a\u65f6\u4e0e\u8fde\u63a5|\u5de5\u5177\u7bb1|\u914d\u7f6e/u;
const EXTERNAL_PRODUCT_RE = /\b(?:\u004cinear|\u0052aycast|\u0056S\s*Code|\u0041tom|\u004frca|\u0049buki|\u00543[\s_-]*Code|\u0043odex[\s_-]*Dot)\b/u;

test("marketplace semantic copy-density & 4-col grid SSOT constants match contract", () => {
  assert.equal(MARKETPLACE_CARD_TITLE_MAX_GRAPHEMES, 14);
  assert.equal(MARKETPLACE_CARD_DESC_MAX_GRAPHEMES, 28);
  assert.equal(MARKETPLACE_CARD_MAX_BADGES, 1);
  assert.equal(MARKETPLACE_SECTION_INTRO_MAX_GRAPHEMES, 24);
  assert.equal(MARKETPLACE_GRID_DESKTOP_COLUMNS, 4);
  assert.equal(MARKETPLACE_CARD_HEIGHT_TOLERANCE_PX, 2);
  assert.equal(MARKETPLACE_CARD_WIDTH_TOLERANCE_PX, 2);
});

test("all 15 official assistant plugins and 17 manifest.json files stay within concise copy budgets with 0 retired/external terms", () => {
  assert.equal(OFFICIAL_ASSISTANT_PLUGIN_CATALOG.length, 15);
  assert.equal(ALL_ASSISTANT_PLUGIN_IDS.length, 15);

  const sticker = OFFICIAL_ASSISTANT_PLUGIN_CATALOG.find((p) => p.id === "sticker-studio");
  assert.ok(sticker, "sticker-studio must exist in OFFICIAL_ASSISTANT_PLUGIN_CATALOG");
  assert.equal(sticker.summaryZh, "制作与复用个人表情包");
  assert.equal(
    sticker.summaryZh.includes("联动 AI 生图"),
    false,
    "sticker-studio summaryZh must omit duplicate dependency prefix so depNames displays it once",
  );

  for (const entry of OFFICIAL_ASSISTANT_PLUGIN_CATALOG) {
    assert.ok(
      graphemeCount(entry.nameZh) <= MARKETPLACE_CARD_TITLE_MAX_GRAPHEMES,
      `${entry.id} nameZh "${entry.nameZh}" exceeds ${MARKETPLACE_CARD_TITLE_MAX_GRAPHEMES} graphemes`,
    );
    assert.ok(
      graphemeCount(entry.summaryZh) >= 6 && graphemeCount(entry.summaryZh) <= MARKETPLACE_CARD_DESC_MAX_GRAPHEMES,
      `${entry.id} summaryZh "${entry.summaryZh}" out of bounds (${graphemeCount(entry.summaryZh)})`,
    );
    assert.doesNotMatch(entry.nameZh, RETIRED_WORDS_RE, `${entry.id} nameZh contains retired wording`);
    assert.doesNotMatch(entry.summaryZh, RETIRED_WORDS_RE, `${entry.id} summaryZh contains retired wording`);
    assert.doesNotMatch(entry.summaryZh, EXTERNAL_PRODUCT_RE, `${entry.id} summaryZh mentions external product`);

    const manifestPath = path.join(REPO_ROOT, "plugins", "assistant", entry.id, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      id?: string;
      summaryZh?: string;
      summary?: string;
    };
    assert.equal(manifest.id, entry.id);
    const manifestDesc = manifest.summaryZh ?? manifest.summary ?? "";
    assert.equal(
      manifestDesc,
      entry.summaryZh,
      `plugins/assistant/${entry.id}/manifest.json summary must stay in sync with pluginSdk.ts`,
    );
    assert.ok(
      graphemeCount(manifestDesc) <= MARKETPLACE_CARD_DESC_MAX_GRAPHEMES,
      `manifest ${entry.id} summary exceeds ${MARKETPLACE_CARD_DESC_MAX_GRAPHEMES} graphemes`,
    );
  }

  for (const pocketId of ["ai-browser", "computer-use"] as const) {
    const manifestPath = path.join(REPO_ROOT, "plugins", "pocket", pocketId, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      id?: string;
      name?: string;
      summary?: string;
    };
    assert.equal(manifest.id, pocketId);
    assert.ok(
      cjkVisualWidth(manifest.name ?? "") <= MARKETPLACE_CARD_TITLE_MAX_GRAPHEMES,
      `pocket manifest ${pocketId} name exceeds visual title budget`,
    );
    assert.ok(
      graphemeCount(manifest.summary ?? "") <= MARKETPLACE_CARD_DESC_MAX_GRAPHEMES,
      `pocket manifest ${pocketId} summary "${manifest.summary}" exceeds ${MARKETPLACE_CARD_DESC_MAX_GRAPHEMES} graphemes`,
    );
    assert.doesNotMatch(manifest.summary ?? "", RETIRED_WORDS_RE);
  }

  assert.ok(graphemeCount(ACTION_CHAIN_PLUGIN_PACK.nameZh) <= MARKETPLACE_CARD_TITLE_MAX_GRAPHEMES);
  assert.ok(graphemeCount(ACTION_CHAIN_PLUGIN_PACK.descriptionZh) <= MARKETPLACE_CARD_DESC_MAX_GRAPHEMES);
  assert.doesNotMatch(ACTION_CHAIN_PLUGIN_PACK.descriptionZh, RETIRED_WORDS_RE);

  for (const meta of Object.values(PLUGIN_AUDIENCE_META)) {
    assert.ok(
      graphemeCount(meta.descriptionZh) <= MARKETPLACE_SECTION_INTRO_MAX_GRAPHEMES,
      `PLUGIN_AUDIENCE_META.${meta.id} descriptionZh exceeds ${MARKETPLACE_SECTION_INTRO_MAX_GRAPHEMES} graphemes`,
    );
    assert.doesNotMatch(meta.descriptionZh, RETIRED_WORDS_RE);
  }
});

test("all 12 built-in theme presets and 5 agent icon themes obey copy budgets and ban external product mentions", () => {
  assert.equal(BUILTIN_THEME_JSON.length, 12);
  for (const raw of BUILTIN_THEME_JSON) {
    const theme = raw as { id: string; name: string; nameZh: string; description: string; descriptionZh: string };
    assert.ok(
      cjkVisualWidth(theme.nameZh) <= MARKETPLACE_CARD_TITLE_MAX_GRAPHEMES,
      `theme ${theme.id} nameZh "${theme.nameZh}" exceeds visual width ${MARKETPLACE_CARD_TITLE_MAX_GRAPHEMES}`,
    );
    assert.ok(
      graphemeCount(theme.descriptionZh) >= 6 && graphemeCount(theme.descriptionZh) <= MARKETPLACE_CARD_DESC_MAX_GRAPHEMES,
      `theme ${theme.id} descriptionZh "${theme.descriptionZh}" out of bounds (${graphemeCount(theme.descriptionZh)})`,
    );
    assert.doesNotMatch(theme.description, EXTERNAL_PRODUCT_RE, `theme ${theme.id} English description leaks external product name`);
    assert.doesNotMatch(theme.descriptionZh, EXTERNAL_PRODUCT_RE, `theme ${theme.id} Chinese description leaks external product name`);
    assert.doesNotMatch(theme.descriptionZh, RETIRED_WORDS_RE, `theme ${theme.id} Chinese description leaks retired wording`);
  }

  assert.equal(BUILTIN_AGENT_ICON_THEMES.length, 5);
  for (const pack of BUILTIN_AGENT_ICON_THEMES) {
    assert.ok(
      graphemeCount(pack.nameZh) <= MARKETPLACE_CARD_TITLE_MAX_GRAPHEMES,
      `agent icon theme ${pack.id} nameZh exceeds ${MARKETPLACE_CARD_TITLE_MAX_GRAPHEMES} graphemes`,
    );
    assert.ok(
      graphemeCount(pack.descriptionZh) <= MARKETPLACE_CARD_DESC_MAX_GRAPHEMES,
      `agent icon theme ${pack.id} descriptionZh exceeds ${MARKETPLACE_CARD_DESC_MAX_GRAPHEMES} graphemes`,
    );
    assert.doesNotMatch(pack.descriptionZh, RETIRED_WORDS_RE);
    assert.doesNotMatch(pack.descriptionZh, EXTERNAL_PRODUCT_RE);
  }
});
