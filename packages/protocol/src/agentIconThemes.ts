/**
 * Agent Icon Theme Pack v1 contracts, strict XSS-safe validator, 5 curated built-in
 * themes (with `default` Official Brand Vectors selected by default), and deterministic
 * multi-platform icon resolver for Herdr Pocket.
 *
 * Mirrors `fileIconThemes.ts`: user-imported packs NEVER contain raw HTML or unsanitized
 * SVG markup. Custom overrides only accept strictly allowlisted `SafeSvgShapeV1` primitives
 * and safe `#RRGGBB` / `currentColor` values.
 */
import type { ExtensionAuthor, ExtensionValidationResult } from "./extensions.ts";
import type { SafeSvgShapeV1 } from "./fileIconThemes.ts";
import {
  AGENT_ICON_GLYPHS,
  ALL_AGENT_ICON_IDS,
  type AgentGlyphPath,
  type AgentIconId,
} from "./agentIconGlyphs.ts";
import { canonicalUnifloHarnessId } from "./harnessRegistry.ts";
import { MODEL_BRAND_ICONS, type ModelBrandIconSpec } from "./modelIcons.ts";

export const DEFAULT_AGENT_ICON_THEME_ID = "default";

export const BUILTIN_AGENT_ICON_THEME_IDS = [
  "default",
  "uniflo-mono",
  "pocket-cute",
  "soft-badge",
  "terminal-mono",
] as const;

export type BuiltinAgentIconThemeId = (typeof BUILTIN_AGENT_ICON_THEME_IDS)[number];

export const DEFAULT_AGENT_ICON_PREVIEW_HARNESSES: readonly AgentIconId[] = [
  "claude",
  "codex",
  "gemini",
  "opencode",
  "cursor",
  "shell",
] as const;

export type AgentIconRenderMode =
  | "official-color"
  | "monochrome"
  | "sticker"
  | "tinted-badge"
  | "monogram";

export type AgentIconShapeContainer = "none" | "squircle" | "circle";

export interface AgentIconOverrideV1 {
  /** Declarative 24x24 safe vector primitives (reuses SafeSvgShapeV1; raw SVG/HTML is forbidden). */
  shapes?: SafeSvgShapeV1[];
  /** Brand foreground color override (`#RRGGBB`, `#RRGGBBAA`, or `currentColor`). */
  lightColor?: string;
  darkColor?: string;
  /** Optional container background color override (`#RRGGBB` or `#RRGGBBAA`). */
  lightBg?: string;
  darkBg?: string;
  /** Compact 1-3 character monogram override. */
  glyph?: string;
}

export interface AgentIconThemePackV1 {
  schemaVersion: 1;
  kind: "agent-icon-theme";
  id: string;
  name: string;
  nameZh: string;
  version: string;
  author: ExtensionAuthor;
  license: string;
  description: string;
  descriptionZh: string;
  tags: string[];
  renderMode: AgentIconRenderMode;
  container: AgentIconShapeContainer;
  /** Optional parent theme id to inherit base mode and overrides from. */
  extends?: string;
  /** Representative harness IDs rendered in settings & gallery preview strips. */
  previewHarnesses: readonly string[];
  /** Per-harness overrides keyed by canonical AgentIconId (`claude`, `codex`, ..., `shell`, `unknown`). */
  overrides?: Record<string, AgentIconOverrideV1>;
}

export interface MergedAgentIconThemePack {
  id: string;
  renderMode: AgentIconRenderMode;
  container: AgentIconShapeContainer;
  previewHarnesses: readonly AgentIconId[];
  overrides: Record<string, AgentIconOverrideV1>;
}

export interface AgentIconMeta {
  readonly id: AgentIconId;
  readonly label: string;
  readonly lightColor: string;
  readonly darkColor: string;
  readonly lightBg: string;
  readonly darkBg: string;
  readonly sticker: string;
  readonly monogram: string;
  readonly mono?: boolean;
}

export interface ResolvedAgentIconSpec {
  themeId: string;
  harnessId: AgentIconId;
  label: string;
  renderMode: AgentIconRenderMode;
  container: AgentIconShapeContainer;
  /** Foreground color for vector glyphs & monograms (`#RRGGBB[AA]` or `currentColor`). */
  color: string;
  /** Background surface fill when container is rendered as a tinted badge or sticker disc. */
  bg?: string;
  /** Official multi-color or gradient SVG spec when `renderMode === "official-color"` and not shape-overridden. */
  officialColorSpec?: ModelBrandIconSpec;
  /** Custom validated declarative 24x24 shapes from user overrides. */
  customShapes?: readonly SafeSvgShapeV1[];
  /** Built-in 24x24 monochrome brand glyph paths (guaranteed non-empty for all 41 IDs). */
  glyphPaths: readonly AgentGlyphPath[];
  /** Sticker relative asset path (ONLY populated when `renderMode === "sticker"`). */
  sticker?: string;
  /** Compact 1-3 character monogram text. */
  monogram: string;
  mono?: boolean;
}

const PEACH = { lightBg: "#FFDCCB", darkBg: "#5A3A33" } as const;
const LAVENDER = { lightBg: "#E6DCFF", darkBg: "#41365C" } as const;
const MINT = { lightBg: "#CFF1E5", darkBg: "#244339" } as const;
const SKY = { lightBg: "#D4EBFB", darkBg: "#243F55" } as const;
const BUTTER = { lightBg: "#FFF0B8", darkBg: "#4D4426" } as const;
const GREY = { lightBg: "#ECE8F1", darkBg: "#3A3446" } as const;
const ROSE = { lightBg: "#FFDDE7", darkBg: "#4E2C3A" } as const;

export const AGENT_ICON_METADATA: Readonly<Record<AgentIconId, AgentIconMeta>> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    lightColor: "#D97757",
    darkColor: "#EA8C6B",
    ...PEACH,
    sticker: "vendors/claude-code.webp",
    monogram: "C",
  },
  codex: {
    id: "codex",
    label: "Codex",
    lightColor: "#4F46E5",
    darkColor: "#818CF8",
    ...MINT,
    sticker: "vendors/codex.webp",
    monogram: "</>",
    mono: true,
  },
  gemini: {
    id: "gemini",
    label: "Gemini CLI",
    lightColor: "#2563EB",
    darkColor: "#60A5FA",
    ...BUTTER,
    sticker: "vendors/gemini.webp",
    monogram: "G",
  },
  dsh: {
    id: "dsh",
    label: "DeepSeek Harness",
    lightColor: "#4D6BFE",
    darkColor: "#7590FF",
    ...SKY,
    sticker: "vendors/dsh.webp",
    monogram: "D",
  },
  qwen: {
    id: "qwen",
    label: "Qwen Work",
    lightColor: "#615CED",
    darkColor: "#8B87FF",
    ...ROSE,
    sticker: "vendors/qwen.webp",
    monogram: "Q",
  },
  kimi: {
    id: "kimi",
    label: "Kimi Code",
    lightColor: "#0369A1",
    darkColor: "#9AE2FD",
    lightBg: "#DFF2FE",
    darkBg: "#19354A",
    sticker: "vendors/kimi.webp",
    monogram: "K",
  },
  minimax: {
    id: "minimax",
    label: "MiniMax Code",
    lightColor: "#E2167E",
    darkColor: "#F472B6",
    ...ROSE,
    sticker: "vendors/minimax.webp",
    monogram: "M",
  },
  mimocode: {
    id: "mimocode",
    label: "MiMo Code",
    lightColor: "#A83708",
    darkColor: "#FECA8E",
    lightBg: "#FFEBDC",
    darkBg: "#49291C",
    sticker: "vendors/mimocode.webp",
    monogram: "M",
  },
  grok: {
    id: "grok",
    label: "Grok",
    lightColor: "#A8320A",
    darkColor: "#FEC88A",
    lightBg: "#FFECD9",
    darkBg: "#47281A",
    sticker: "vendors/grok.webp",
    monogram: "G",
  },
  copilot: {
    id: "copilot",
    label: "GitHub Copilot CLI",
    lightColor: "#6D28D9",
    darkColor: "#D2C4FE",
    lightBg: "#EFE9FF",
    darkBg: "#2F234B",
    sticker: "vendors/copilot.webp",
    monogram: "CP",
    mono: true,
  },
  cursor: {
    id: "cursor",
    label: "Cursor Agent",
    lightColor: "#4338CA",
    darkColor: "#C7D2FE",
    lightBg: "#E8ECFF",
    darkBg: "#26284F",
    sticker: "vendors/cursor.webp",
    monogram: "Cu",
  },
  opencode: {
    id: "opencode",
    label: "OpenCode",
    lightColor: "#0F766E",
    darkColor: "#99F6E4",
    lightBg: "#D9F7F2",
    darkBg: "#193836",
    sticker: "vendors/opencode.webp",
    monogram: "{}",
    mono: true,
  },
  cline: {
    id: "cline",
    label: "Cline",
    lightColor: "#4F46E5",
    darkColor: "#818CF8",
    ...GREY,
    sticker: "vendors/cline.webp",
    monogram: "Cl",
  },
  roo: {
    id: "roo",
    label: "Roo Code",
    lightColor: "#E05A47",
    darkColor: "#F87171",
    ...PEACH,
    sticker: "vendors/roo.webp",
    monogram: "R",
  },
  kilo: {
    id: "kilo",
    label: "Kilo Code",
    lightColor: "#CA8A04",
    darkColor: "#FACC15",
    ...BUTTER,
    sticker: "vendors/kilo.webp",
    monogram: "K",
  },
  kiro: {
    id: "kiro",
    label: "Kiro",
    lightColor: "#7C3AED",
    darkColor: "#A78BFA",
    ...LAVENDER,
    sticker: "vendors/kiro.webp",
    monogram: "Kr",
  },
  devin: {
    id: "devin",
    label: "Devin",
    lightColor: "#10B981",
    darkColor: "#34D399",
    ...MINT,
    sticker: "vendors/devin.webp",
    monogram: "Dv",
  },
  qoder: {
    id: "qoder",
    label: "Qoder",
    lightColor: "#16A34A",
    darkColor: "#4ADE80",
    ...MINT,
    sticker: "vendors/qoder.webp",
    monogram: "Q",
  },
  antigravity: {
    id: "antigravity",
    label: "Antigravity",
    lightColor: "#2563EB",
    darkColor: "#60A5FA",
    ...SKY,
    sticker: "vendors/antigravity.webp",
    monogram: "A",
  },
  pi: {
    id: "pi",
    label: "Pi",
    lightColor: "#7C3AED",
    darkColor: "#C4B5FD",
    ...LAVENDER,
    sticker: "vendors/pi.webp",
    monogram: "π",
  },
  omp: {
    id: "omp",
    label: "oh-my-pi",
    lightColor: "#8B5CF6",
    darkColor: "#DDD6FE",
    ...LAVENDER,
    sticker: "vendors/omp.webp",
    monogram: "π",
  },
  commandcode: {
    id: "commandcode",
    label: "Command Code",
    lightColor: "#5B21B6",
    darkColor: "#D8CEFE",
    lightBg: "#F0E8FF",
    darkBg: "#33254D",
    sticker: "vendors/commandcode.webp",
    monogram: "⌘",
  },
  codebuddy: {
    id: "codebuddy",
    label: "CodeBuddy",
    lightColor: "#4F46E5",
    darkColor: "#818CF8",
    ...LAVENDER,
    sticker: "vendors/codebuddy.webp",
    monogram: "CB",
    mono: true,
  },
  workbuddy: {
    id: "workbuddy",
    label: "WorkBuddy",
    lightColor: "#0284C7",
    darkColor: "#38BDF8",
    ...SKY,
    sticker: "vendors/workbuddy.webp",
    monogram: "W",
  },
  factory: {
    id: "factory",
    label: "Factory Droid",
    lightColor: "#EA580C",
    darkColor: "#FB923C",
    ...PEACH,
    sticker: "vendors/factory.webp",
    monogram: "FD",
    mono: true,
  },
  hermes: {
    id: "hermes",
    label: "Hermes",
    lightColor: "#D97706",
    darkColor: "#FBBF24",
    ...BUTTER,
    sticker: "vendors/hermes.webp",
    monogram: "H",
  },
  openclaw: {
    id: "openclaw",
    label: "OpenClaw",
    lightColor: "#E11D48",
    darkColor: "#FB7185",
    ...ROSE,
    sticker: "vendors/openclaw.webp",
    monogram: "O",
  },
  reasonix: {
    id: "reasonix",
    label: "Reasonix",
    lightColor: "#0369A1",
    darkColor: "#38BDF8",
    ...SKY,
    sticker: "vendors/reasonix.webp",
    monogram: "R",
  },
  zcode: {
    id: "zcode",
    label: "ZCode",
    lightColor: "#1D4ED8",
    darkColor: "#B8DCFE",
    lightBg: "#E2EEFF",
    darkBg: "#1D3050",
    sticker: "vendors/zcode.webp",
    monogram: "Z",
  },
  craft: {
    id: "craft",
    label: "Craft Agents",
    lightColor: "#6366F1",
    darkColor: "#818CF8",
    ...LAVENDER,
    sticker: "vendors/craft.webp",
    monogram: "Cr",
  },
  deveco: {
    id: "deveco",
    label: "DevEco Code",
    lightColor: "#0A59F7",
    darkColor: "#60A5FA",
    ...SKY,
    sticker: "vendors/deveco.webp",
    monogram: "DE",
    mono: true,
  },
  crosery: {
    id: "crosery",
    label: "Crosery Agent",
    lightColor: "#E11D48",
    darkColor: "#FB7185",
    ...ROSE,
    sticker: "vendors/crosery.webp",
    monogram: "Cr",
  },
  prime: {
    id: "prime",
    label: "Prime",
    lightColor: "#047857",
    darkColor: "#99F6D4",
    lightBg: "#DCF7EC",
    darkBg: "#183B2E",
    sticker: "vendors/prime.webp",
    monogram: "P",
  },
  kodu: {
    id: "kodu",
    label: "Kodu",
    lightColor: "#059669",
    darkColor: "#34D399",
    ...MINT,
    sticker: "vendors/kodu.webp",
    monogram: "Kd",
  },
  amp: {
    id: "amp",
    label: "Amp",
    lightColor: "#F34E3F",
    darkColor: "#F87171",
    ...PEACH,
    sticker: "vendors/amp.webp",
    monogram: "Am",
  },
  crush: {
    id: "crush",
    label: "Crush",
    lightColor: "#EC4899",
    darkColor: "#F472B6",
    ...ROSE,
    sticker: "vendors/crush.webp",
    monogram: "Cr",
  },
  goose: {
    id: "goose",
    label: "Goose",
    lightColor: "#92400E",
    darkColor: "#FDE07A",
    lightBg: "#FEF3D6",
    darkBg: "#453317",
    sticker: "vendors/goose.webp",
    monogram: "Go",
  },
  aider: {
    id: "aider",
    label: "Aider",
    lightColor: "#16A34A",
    darkColor: "#4ADE80",
    ...MINT,
    sticker: "vendors/aider.webp",
    monogram: "Ai",
  },
  iflow: {
    id: "iflow",
    label: "iFlow",
    lightColor: "#0EA5E9",
    darkColor: "#38BDF8",
    ...SKY,
    sticker: "vendors/iflow.webp",
    monogram: "iF",
  },
  shell: {
    id: "shell",
    label: "终端",
    lightColor: "#0F766E",
    darkColor: "#99F6EA",
    lightBg: "#DAF6F0",
    darkBg: "#173A35",
    sticker: "vendors/shell.webp",
    monogram: ">_",
    mono: true,
  },
  unknown: {
    id: "unknown",
    label: "通用智能体",
    lightColor: "#BE185D",
    darkColor: "#FBC4E2",
    lightBg: "#FFE4F0",
    darkBg: "#462238",
    sticker: "vendors/unknown.webp",
    monogram: "AI",
    mono: true,
  },
};

/** Official four-color gradient spec for Antigravity built on its canonical arch path. */
const ANTIGRAVITY_OFFICIAL_SPEC: ModelBrandIconSpec = {
  id: "google",
  label: "Antigravity",
  brandColor: "#4285F4",
  viewBox: "0 0 24 24",
  gradients: [
    {
      localId: "ag0",
      x1: "2",
      y1: "22",
      x2: "22",
      y2: "2",
      gradientUnits: "userSpaceOnUse",
      stops: [
        { offset: "0%", color: "#4285F4" },
        { offset: "38%", color: "#EA4335" },
        { offset: "70%", color: "#FBBC05" },
        { offset: "100%", color: "#34A853" },
      ],
    },
  ],
  elements: AGENT_ICON_GLYPHS.antigravity.map((g) => ({
    tag: "path" as const,
    d: g.d,
    fillGradient: "ag0",
    fillRule: g.fillRule ?? "evenodd",
  })),
};

/** Adaptive Qwen spec reusing MODEL_BRAND_ICONS.qwen geometry with light/dark accessible fill. */
const QWEN_ADAPTIVE_OFFICIAL_SPEC: ModelBrandIconSpec = {
  ...MODEL_BRAND_ICONS.qwen,
  elements: MODEL_BRAND_ICONS.qwen.elements.map((el) => ({
    ...el,
    fill: "currentColor",
  })),
};

/** Multi-color / official vector specs used by the `default` (Official) theme. */
export const OFFICIAL_AGENT_COLOR_SPECS: Readonly<Partial<Record<AgentIconId, ModelBrandIconSpec>>> = {
  claude: MODEL_BRAND_ICONS.claude,
  codex: MODEL_BRAND_ICONS.codex,
  gemini: MODEL_BRAND_ICONS.gemini,
  dsh: MODEL_BRAND_ICONS.deepseek,
  qwen: QWEN_ADAPTIVE_OFFICIAL_SPEC,
  kimi: MODEL_BRAND_ICONS.kimi,
  minimax: MODEL_BRAND_ICONS.minimax,
  mimocode: MODEL_BRAND_ICONS.xiaomimimo,
  grok: MODEL_BRAND_ICONS.grok,
  copilot: MODEL_BRAND_ICONS.githubcopilot,
  antigravity: ANTIGRAVITY_OFFICIAL_SPEC,
};

export const BUILTIN_AGENT_ICON_THEMES: readonly AgentIconThemePackV1[] = [
  {
    schemaVersion: 1,
    kind: "agent-icon-theme",
    id: "default",
    name: "Official",
    nameZh: "官方默认",
    version: "1.0.0",
    author: { name: "Herdr Pocket" },
    license: "AGPL-3.0-only",
    description: "Vibrant brand vector icons in soft tinted squircle badges with adaptive light and dark contrast.",
    descriptionZh: "全彩品牌矢量图标搭配柔光圆角底托，亮暗双模式自动校准对比度。",
    tags: ["official", "color", "vector"],
    renderMode: "official-color",
    container: "squircle",
    previewHarnesses: DEFAULT_AGENT_ICON_PREVIEW_HARNESSES,
  },
  {
    schemaVersion: 1,
    kind: "agent-icon-theme",
    id: "uniflo-mono",
    name: "Monochrome",
    nameZh: "极简单色",
    version: "1.0.0",
    author: { name: "Herdr Pocket" },
    license: "MIT",
    description: "Clean monochrome 24x24 brand vector glyphs matching sidebar ink hierarchy with zero color noise.",
    descriptionZh: "纯单色 24×24 品牌矢量轮廓，零彩色干扰，自然融入侧栏与标签页层级。",
    tags: ["minimal", "monochrome", "vector"],
    renderMode: "monochrome",
    container: "none",
    previewHarnesses: DEFAULT_AGENT_ICON_PREVIEW_HARNESSES,
  },
  {
    schemaVersion: 1,
    kind: "agent-icon-theme",
    id: "pocket-cute",
    name: "Kawaii Stickers",
    nameZh: "萌趣贴纸",
    version: "1.0.0",
    author: { name: "Herdr Pocket" },
    license: "AGPL-3.0-only",
    description: "Classic hand-drawn pastel circular sticker avatars across all 41 harnesses and terminals.",
    descriptionZh: "完整保留经典粉彩手绘圆贴纸风格，覆盖全部 41 款智能体与终端。",
    tags: ["cute", "pastel", "sticker"],
    renderMode: "sticker",
    container: "circle",
    previewHarnesses: DEFAULT_AGENT_ICON_PREVIEW_HARNESSES,
  },
  {
    schemaVersion: 1,
    kind: "agent-icon-theme",
    id: "soft-badge",
    name: "Soft Badge",
    nameZh: "柔和色卡",
    version: "1.0.0",
    author: { name: "Herdr Pocket" },
    license: "AGPL-3.0-only",
    description: "High-contrast brand vector silhouettes centered inside soft pastel squircle tiles.",
    descriptionZh: "圆角柔和色卡底块搭配高对比品牌矢量剪影，小尺寸列表清晰易辨。",
    tags: ["badge", "pastel", "vector"],
    renderMode: "tinted-badge",
    container: "squircle",
    previewHarnesses: DEFAULT_AGENT_ICON_PREVIEW_HARNESSES,
  },
  {
    schemaVersion: 1,
    kind: "agent-icon-theme",
    id: "terminal-mono",
    name: "Monogram",
    nameZh: "极客字符",
    version: "1.0.0",
    author: { name: "Herdr Pocket" },
    license: "AGPL-3.0-only",
    description: "Compact monospace monogram tiles with subtle hairline borders for high-density workspaces.",
    descriptionZh: "等宽字符简标搭配极简细描边方圆底块，专为高密度终端工作区打造。",
    tags: ["terminal", "monogram", "minimal"],
    renderMode: "monogram",
    container: "squircle",
    previewHarnesses: DEFAULT_AGENT_ICON_PREVIEW_HARNESSES,
  },
] as const;

const BUILTIN_AGENT_THEME_BY_ID: ReadonlyMap<string, AgentIconThemePackV1> = new Map(
  BUILTIN_AGENT_ICON_THEMES.map((t) => [t.id, t]),
);

const AGENT_ICON_ID_SET = new Set<string>(ALL_AGENT_ICON_IDS);

const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const HEX_RE = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const HARNESS_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const PATH_D_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,+\-\s]{1,2400}$/;
const POINTS_RE = /^[0-9.,+\-\s]{1,600}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const UNSAFE_MARKUP_RE = /<\s*\/?\s*(?:script|svg|img|iframe|object|embed|style|link|meta|foreignobject)\b|javascript:|data:text\/html|on[a-z]+\s*=/i;

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const ALLOWED_LICENSES = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "MPL-2.0",
  "CC0-1.0",
  "GPL-3.0-only",
  "AGPL-3.0-only",
]);

const RENDER_MODES = new Set<AgentIconRenderMode>([
  "official-color",
  "monochrome",
  "sticker",
  "tinted-badge",
  "monogram",
]);

const SHAPE_CONTAINERS = new Set<AgentIconShapeContainer>(["none", "squircle", "circle"]);
const LINECAPS = new Set(["round", "butt", "square"]);
const LINEJOINS = new Set(["round", "miter", "bevel"]);
const FILL_RULES = new Set(["evenodd", "nonzero"]);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isSafeStr = (v: unknown, min: number, max: number): v is string =>
  typeof v === "string" &&
  v.length >= min &&
  v.length <= max &&
  !CONTROL_CHAR_RE.test(v) &&
  !UNSAFE_MARKUP_RE.test(v);
const isFiniteCoord = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= -64 && v <= 128;

export function isValidAgentIconColorValue(v: unknown, allowNone = false): v is string {
  if (typeof v !== "string") return false;
  if (v === "currentColor") return true;
  if (allowNone && v === "none") return true;
  return HEX_RE.test(v);
}

/** True if `raw` is a syntactically valid synced `agentIconTheme` id (built-in or safe custom slug). */
export function isValidSyncedAgentIconThemeId(raw: unknown): raw is string {
  return typeof raw === "string" && THEME_ID_RE.test(raw);
}

/** Normalizes a synced `agentIconTheme` id for Relay/client storage; returns `undefined` if invalid. */
export function normalizeSyncedAgentIconThemeId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!THEME_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

/** Normalizes any stored `agentIconTheme` id, always falling back to `DEFAULT_AGENT_ICON_THEME_ID` (`"default"`). */
export function normalizeAgentIconThemeId(raw: unknown): string {
  return normalizeSyncedAgentIconThemeId(raw) ?? DEFAULT_AGENT_ICON_THEME_ID;
}

/** Returns true when `id` is one of the 5 built-in Agent Icon Theme IDs. */
export function isBuiltinAgentIconThemeId(id: string): id is BuiltinAgentIconThemeId {
  return BUILTIN_AGENT_THEME_BY_ID.has(id);
}

/** Returns a built-in Agent Icon Theme Pack by ID, or `null` if not built-in. */
export function getBuiltinAgentIconThemePack(id: string): AgentIconThemePackV1 | null {
  return BUILTIN_AGENT_THEME_BY_ID.get(id) ?? null;
}

/** Maps any raw harness string / CLI alias / shell flag to one of the 41 canonical `AgentIconId`s. */
export function resolveAgentIconId(harness?: string | null, isShell = false): AgentIconId {
  if (isShell) return "shell";
  if (typeof harness !== "string") return "unknown";
  const trimmed = harness.trim();
  if (!trimmed) return "unknown";
  const low = trimmed.toLowerCase();
  if (low === "shell" || low === "sh" || low === "bash" || low === "zsh" || low === "fish") {
    return "shell";
  }
  const canonical = canonicalUnifloHarnessId(trimmed);
  if (canonical && AGENT_ICON_ID_SET.has(canonical)) {
    return canonical as AgentIconId;
  }
  if (AGENT_ICON_ID_SET.has(low)) {
    return low as AgentIconId;
  }
  return "unknown";
}

function checkAllowedKeys(
  o: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
  errors: string[],
): void {
  const keys = Object.getOwnPropertyNames(o);
  for (const k of keys) {
    if (FORBIDDEN_OBJECT_KEYS.has(k) || !allowed.includes(k)) {
      errors.push(`${where} 含有不允许的字段「${k}」`);
    }
  }
}

function validateSafeShapeStyle(shape: Record<string, unknown>, where: string, errors: string[]): void {
  if (shape.fill !== undefined && !isValidAgentIconColorValue(shape.fill, true)) {
    errors.push(`${where}.fill 颜色不合法`);
  }
  if (shape.stroke !== undefined && !isValidAgentIconColorValue(shape.stroke, true)) {
    errors.push(`${where}.stroke 颜色不合法`);
  }
  if (
    shape.strokeWidth !== undefined &&
    (typeof shape.strokeWidth !== "number" ||
      !Number.isFinite(shape.strokeWidth) ||
      shape.strokeWidth < 0 ||
      shape.strokeWidth > 4)
  ) {
    errors.push(`${where}.strokeWidth 需在 0–4 之间`);
  }
  if (shape.strokeLinecap !== undefined && (typeof shape.strokeLinecap !== "string" || !LINECAPS.has(shape.strokeLinecap))) {
    errors.push(`${where}.strokeLinecap 不合法`);
  }
  if (shape.strokeLinejoin !== undefined && (typeof shape.strokeLinejoin !== "string" || !LINEJOINS.has(shape.strokeLinejoin))) {
    errors.push(`${where}.strokeLinejoin 不合法`);
  }
  if (
    shape.opacity !== undefined &&
    (typeof shape.opacity !== "number" || !Number.isFinite(shape.opacity) || shape.opacity < 0 || shape.opacity > 1)
  ) {
    errors.push(`${where}.opacity 需在 0–1 之间`);
  }
  if (shape.fillRule !== undefined && (typeof shape.fillRule !== "string" || !FILL_RULES.has(shape.fillRule))) {
    errors.push(`${where}.fillRule 不合法`);
  }
}

function validateSafeShape(raw: unknown, where: string, errors: string[]): void {
  if (!isObj(raw)) {
    errors.push(`${where} 必须是对象`);
    return;
  }
  const styleKeys = ["fill", "stroke", "strokeWidth", "strokeLinecap", "strokeLinejoin", "opacity", "fillRule"] as const;
  switch (raw.tag) {
    case "path":
      checkAllowedKeys(raw, ["tag", "d", ...styleKeys], where, errors);
      if (typeof raw.d !== "string" || !PATH_D_RE.test(raw.d)) {
        errors.push(`${where}.d 含有非法路径指令`);
      }
      break;
    case "rect":
      checkAllowedKeys(raw, ["tag", "x", "y", "width", "height", "rx", "ry", ...styleKeys], where, errors);
      if (
        !isFiniteCoord(raw.x) ||
        !isFiniteCoord(raw.y) ||
        !isFiniteCoord(raw.width) ||
        !isFiniteCoord(raw.height) ||
        raw.width < 0 ||
        raw.height < 0
      ) {
        errors.push(`${where} 矩形坐标无效`);
      }
      if (raw.rx !== undefined && (!isFiniteCoord(raw.rx) || raw.rx < 0)) errors.push(`${where}.rx 无效`);
      if (raw.ry !== undefined && (!isFiniteCoord(raw.ry) || raw.ry < 0)) errors.push(`${where}.ry 无效`);
      break;
    case "circle":
      checkAllowedKeys(raw, ["tag", "cx", "cy", "r", ...styleKeys], where, errors);
      if (!isFiniteCoord(raw.cx) || !isFiniteCoord(raw.cy) || !isFiniteCoord(raw.r) || raw.r <= 0) {
        errors.push(`${where} 圆形参数无效`);
      }
      break;
    case "polygon":
    case "polyline":
      checkAllowedKeys(raw, ["tag", "points", ...styleKeys], where, errors);
      if (typeof raw.points !== "string" || !POINTS_RE.test(raw.points)) {
        errors.push(`${where}.points 坐标串不合法`);
      }
      break;
    case "line":
      checkAllowedKeys(raw, ["tag", "x1", "y1", "x2", "y2", ...styleKeys], where, errors);
      if (!isFiniteCoord(raw.x1) || !isFiniteCoord(raw.y1) || !isFiniteCoord(raw.x2) || !isFiniteCoord(raw.y2)) {
        errors.push(`${where} 线段坐标无效`);
      }
      break;
    default:
      errors.push(`${where}.tag 仅支持 path / rect / circle / polygon / polyline / line`);
      return;
  }
  validateSafeShapeStyle(raw, where, errors);
}

/** Strict runtime validator for `AgentIconThemePackV1` (`agent-icon-theme.json`), 100% XSS-safe. */
export function validateAgentIconThemePack(raw: unknown): ExtensionValidationResult<AgentIconThemePackV1> {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ["智能体图标主题文件必须是 JSON 对象"] };

  checkAllowedKeys(
    raw,
    [
      "schemaVersion",
      "kind",
      "id",
      "name",
      "nameZh",
      "version",
      "author",
      "license",
      "description",
      "descriptionZh",
      "tags",
      "renderMode",
      "container",
      "extends",
      "previewHarnesses",
      "overrides",
    ],
    "智能体图标主题",
    errors,
  );

  if (raw.schemaVersion !== 1) errors.push("schemaVersion 必须为 1");
  if (raw.kind !== "agent-icon-theme") errors.push("kind 必须为 agent-icon-theme");
  if (!isSafeStr(raw.id, 2, 48) || !THEME_ID_RE.test(raw.id)) {
    errors.push("id 必须是 2–48 位小写字母、数字或连字符");
  }
  if (!isSafeStr(raw.name, 2, 48)) errors.push("name 需为 2–48 个安全字符");
  if (!isSafeStr(raw.nameZh, 1, 48)) errors.push("nameZh 需为 1–48 个安全字符");
  if (!isSafeStr(raw.version, 5, 32) || !VERSION_RE.test(raw.version)) {
    errors.push("version 需为 x.y.z 格式");
  }

  if (!isObj(raw.author) || !isSafeStr(raw.author.name, 1, 64)) {
    errors.push("author.name 缺失或不合法");
  } else {
    checkAllowedKeys(raw.author, ["name", "url"], "author", errors);
    if (
      raw.author.url !== undefined &&
      (typeof raw.author.url !== "string" || !/^https:\/\/[^\s<>'"]{1,200}$/.test(raw.author.url))
    ) {
      errors.push("author.url 必须为合法的 https:// 地址");
    }
  }

  if (typeof raw.license !== "string" || !ALLOWED_LICENSES.has(raw.license)) {
    errors.push("license 不在 AGPL-3.0 兼容许可列表中");
  }
  if (!isSafeStr(raw.description, 6, 240)) errors.push("description 需为 6–240 个安全字符");
  if (!isSafeStr(raw.descriptionZh, 4, 240)) errors.push("descriptionZh 需为 4–240 个安全字符");

  if (
    !Array.isArray(raw.tags) ||
    raw.tags.length < 1 ||
    raw.tags.length > 8 ||
    new Set(raw.tags).size !== raw.tags.length ||
    !raw.tags.every((t) => typeof t === "string" && TAG_RE.test(t))
  ) {
    errors.push("tags 需为 1–8 个不重复的小写标签");
  }

  if (typeof raw.renderMode !== "string" || !RENDER_MODES.has(raw.renderMode as AgentIconRenderMode)) {
    errors.push("renderMode 不合法");
  }
  if (typeof raw.container !== "string" || !SHAPE_CONTAINERS.has(raw.container as AgentIconShapeContainer)) {
    errors.push("container 不合法");
  }

  if (raw.extends !== undefined) {
    if (typeof raw.extends !== "string" || !THEME_ID_RE.test(raw.extends)) {
      errors.push("extends 必须是有效的父主题 id");
    } else if (raw.extends === raw.id) {
      errors.push("extends 不能指向自身");
    }
  }

  if (
    !Array.isArray(raw.previewHarnesses) ||
    raw.previewHarnesses.length < 1 ||
    raw.previewHarnesses.length > 12 ||
    !raw.previewHarnesses.every((h) => typeof h === "string" && HARNESS_KEY_RE.test(h))
  ) {
    errors.push("previewHarnesses 需包含 1–12 个合法智能体 id");
  }

  if (raw.overrides !== undefined) {
    if (!isObj(raw.overrides)) {
      errors.push("overrides 必须是对象");
    } else {
      const keys = Object.getOwnPropertyNames(raw.overrides);
      if (keys.length > 128) errors.push("overrides 条目过多（上限 128）");
      for (const k of keys) {
        if (FORBIDDEN_OBJECT_KEYS.has(k) || !HARNESS_KEY_RE.test(k)) {
          errors.push(`overrides 含有非法键「${k}」`);
          continue;
        }
        const ov = raw.overrides[k];
        if (!isObj(ov)) {
          errors.push(`overrides.${k} 必须是对象`);
          continue;
        }
        checkAllowedKeys(ov, ["shapes", "lightColor", "darkColor", "lightBg", "darkBg", "glyph"], `overrides.${k}`, errors);
        if (ov.lightColor !== undefined && !isValidAgentIconColorValue(ov.lightColor, false)) {
          errors.push(`overrides.${k}.lightColor 必须是 #RRGGBB 或 currentColor`);
        }
        if (ov.darkColor !== undefined && !isValidAgentIconColorValue(ov.darkColor, false)) {
          errors.push(`overrides.${k}.darkColor 必须是 #RRGGBB 或 currentColor`);
        }
        if (ov.lightBg !== undefined && (typeof ov.lightBg !== "string" || !HEX_RE.test(ov.lightBg))) {
          errors.push(`overrides.${k}.lightBg 必须是 #RRGGBB`);
        }
        if (ov.darkBg !== undefined && (typeof ov.darkBg !== "string" || !HEX_RE.test(ov.darkBg))) {
          errors.push(`overrides.${k}.darkBg 必须是 #RRGGBB`);
        }
        if (ov.glyph !== undefined) {
          if (typeof ov.glyph !== "string" || ov.glyph.trim().length < 1 || ov.glyph.length > 3 || CONTROL_CHAR_RE.test(ov.glyph)) {
            errors.push(`overrides.${k}.glyph 需为 1–3 位安全字符`);
          }
        }
        if (ov.shapes !== undefined) {
          if (!Array.isArray(ov.shapes) || ov.shapes.length === 0 || ov.shapes.length > 16) {
            errors.push(`overrides.${k}.shapes 需包含 1–16 个矢量图元`);
          } else {
            ov.shapes.forEach((sh, idx) => validateSafeShape(sh, `overrides.${k}.shapes[${idx}]`, errors));
          }
        }
      }
    }
  }

  return errors.length ? { ok: false, errors } : { ok: true, value: raw as unknown as AgentIconThemePackV1 };
}

/** Merges an `AgentIconThemePackV1` with its optional parent chain (`extends`, max depth 4, cycle-safe). */
export function mergeAgentIconThemePack(
  pack: AgentIconThemePackV1,
  resolveParent: (id: string) => AgentIconThemePackV1 | null,
  fallbackBase: AgentIconThemePackV1 = BUILTIN_AGENT_ICON_THEMES[0]!,
): MergedAgentIconThemePack {
  const chain: AgentIconThemePackV1[] = [];
  const visited = new Set<string>();
  let cur: AgentIconThemePackV1 | null = pack;
  while (cur && !visited.has(cur.id) && chain.length < 4) {
    visited.add(cur.id);
    chain.unshift(cur);
    cur = cur.extends ? resolveParent(cur.extends) : null;
  }
  if (chain.length === 0) chain.push(fallbackBase);

  const overrides: Record<string, AgentIconOverrideV1> = Object.create(null);
  for (const layer of chain) {
    if (!layer.overrides) continue;
    for (const [k, v] of Object.entries(layer.overrides)) {
      if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
      const existing = Object.hasOwn(overrides, k) ? overrides[k] : undefined;
      overrides[k] = existing ? { ...existing, ...v } : { ...v };
    }
  }

  const previewHarnesses = pack.previewHarnesses
    .map((h) => resolveAgentIconId(h, h === "shell"))
    .slice(0, 12);

  return {
    id: pack.id,
    renderMode: pack.renderMode,
    container: pack.container,
    previewHarnesses: previewHarnesses.length > 0 ? previewHarnesses : DEFAULT_AGENT_ICON_PREVIEW_HARNESSES,
    overrides,
  };
}

/**
 * Resolves any harness / alias / shell flag into a complete, non-empty `ResolvedAgentIconSpec`
 * for the given merged theme and light/dark appearance mode.
 */
export function resolveAgentIconSpec(
  theme: MergedAgentIconThemePack,
  opts: { harness?: string | null; isShell?: boolean; mode?: "light" | "dark" },
): ResolvedAgentIconSpec {
  const mode = opts.mode ?? "light";
  const harnessId = resolveAgentIconId(opts.harness, Boolean(opts.isShell));
  const meta = AGENT_ICON_METADATA[harnessId];
  const glyphPaths = AGENT_ICON_GLYPHS[harnessId];
  const override = Object.hasOwn(theme.overrides, harnessId) ? theme.overrides[harnessId] : undefined;

  const isDark = mode === "dark";
  const defaultColor = isDark ? meta.darkColor : meta.lightColor;
  const overrideColor = isDark ? override?.darkColor : override?.lightColor;
  const overrideBg = isDark ? override?.darkBg : override?.lightBg;

  const color =
    overrideColor ??
    (theme.renderMode === "monochrome" ? "currentColor" : defaultColor);

  const bg =
    overrideBg ??
    (theme.renderMode === "tinted-badge" ||
    theme.renderMode === "sticker" ||
    (theme.renderMode === "official-color" && theme.container !== "none")
      ? (isDark ? meta.darkBg : meta.lightBg)
      : undefined);

  const customShapes = override?.shapes && override.shapes.length > 0 ? override.shapes : undefined;
  const officialColorSpec =
    theme.renderMode === "official-color" && !customShapes
      ? OFFICIAL_AGENT_COLOR_SPECS[harnessId]
      : undefined;

  const sticker = theme.renderMode === "sticker" ? meta.sticker : undefined;
  const monogram = override?.glyph ?? meta.monogram;
  const displayLabel =
    harnessId === "unknown" && !opts.isShell && typeof opts.harness === "string" && opts.harness.trim()
      ? opts.harness.trim()
      : meta.label;

  return {
    themeId: theme.id,
    harnessId,
    label: displayLabel,
    renderMode: theme.renderMode,
    container: theme.container,
    color,
    ...(bg ? { bg } : {}),
    ...(officialColorSpec ? { officialColorSpec } : {}),
    ...(customShapes ? { customShapes } : {}),
    glyphPaths,
    ...(sticker ? { sticker } : {}),
    monogram,
    ...(meta.mono ? { mono: true } : {}),
  };
}

/** Convenience helper to resolve against a built-in theme ID without instantiating a store. */
export function resolveBuiltinAgentIconSpec(
  themeId: string | undefined,
  opts: { harness?: string | null; isShell?: boolean; mode?: "light" | "dark" },
): ResolvedAgentIconSpec {
  const pack = getBuiltinAgentIconThemePack(themeId ?? DEFAULT_AGENT_ICON_THEME_ID) ?? BUILTIN_AGENT_ICON_THEMES[0]!;
  const merged = mergeAgentIconThemePack(pack, getBuiltinAgentIconThemePack);
  return resolveAgentIconSpec(merged, opts);
}
