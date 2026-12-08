import { canonicalUnifloHarnessId } from "@herdr-pocket/protocol";

export interface VendorLook {
  label: string;
  bg: string;
  darkBg: string;
  sticker?: string;
  glyph: string;
  mono?: boolean;
}

const PEACH = { bg: "#FFDCCB", darkBg: "#5A3A33" };
const LAVENDER = { bg: "#E6DCFF", darkBg: "#41365C" };
const MINT = { bg: "#CFF1E5", darkBg: "#244339" };
const SKY = { bg: "#D4EBFB", darkBg: "#243F55" };
const BUTTER = { bg: "#FFF0B8", darkBg: "#4D4426" };
const GREY = { bg: "#ECE8F1", darkBg: "#3A3446" };
const ROSE = { bg: "#FFDDE7", darkBg: "#4E2C3A" };

const LOOKS: Record<string, VendorLook> = {
  claude: { label: "Claude Code", ...PEACH, sticker: "vendors/claude-code.webp", glyph: "C" },
  codex: { label: "Codex", ...MINT, sticker: "vendors/codex.webp", glyph: "</>", mono: true },
  cursor: { label: "Cursor", ...GREY, sticker: "vendors/cursor.webp", glyph: "C" },
  gemini: { label: "Gemini", ...BUTTER, sticker: "vendors/gemini.webp", glyph: "G" },
  hermes: { label: "Hermes", ...BUTTER, sticker: "vendors/hermes.webp", glyph: "H" },
  kimi: { label: "Kimi", ...SKY, sticker: "vendors/kimi.webp", glyph: "K" },
  opencode: { label: "OpenCode", ...SKY, sticker: "vendors/opencode.webp", glyph: "{ }", mono: true },
  pi: { label: "Pi", ...LAVENDER, sticker: "vendors/pi.webp", glyph: "π" },
  omp: { label: "omp", ...LAVENDER, sticker: "vendors/omp.webp", glyph: "π" },
  qwen: { label: "Qwen", ...ROSE, sticker: "vendors/qwen.webp", glyph: "Q" },
  antigravity: { label: "Antigravity", ...SKY, sticker: "vendors/antigravity.webp", glyph: "A" },
  cline: { label: "Cline", ...GREY, sticker: "vendors/cline.webp", glyph: "C" },
  codebuddy: { label: "CodeBuddy", ...LAVENDER, sticker: "vendors/codebuddy.webp", glyph: "C" },
  commandcode: { label: "Command Code", ...GREY, sticker: "vendors/commandcode.webp", glyph: "⌘" },
  copilot: { label: "Copilot", ...GREY, sticker: "vendors/copilot.webp", glyph: "C" },
  devin: { label: "Devin", ...MINT, sticker: "vendors/devin.webp", glyph: "D" },
  dsh: { label: "DeepSeek Harness", ...SKY, sticker: "vendors/dsh.webp", glyph: "D" },
  grok: { label: "Grok", ...GREY, sticker: "vendors/grok.webp", glyph: "G" },
  kilo: { label: "Kilo Code", ...BUTTER, sticker: "vendors/kilo.webp", glyph: "K" },
  kiro: { label: "Kiro", ...LAVENDER, sticker: "vendors/kiro.webp", glyph: "K" },
  mimocode: { label: "MiMo Code", ...PEACH, sticker: "vendors/mimocode.webp", glyph: "M" },
  minimax: { label: "MiniMax Code", ...ROSE, sticker: "vendors/minimax.webp", glyph: "M" },
  openclaw: { label: "OpenClaw", ...ROSE, sticker: "vendors/openclaw.webp", glyph: "O" },
  qoder: { label: "Qoder", ...MINT, sticker: "vendors/qoder.webp", glyph: "Q" },
  reasonix: { label: "Reasonix", ...SKY, sticker: "vendors/reasonix.webp", glyph: "R" },
  roo: { label: "Roo Code", ...PEACH, sticker: "vendors/roo.webp", glyph: "R" },
  zcode: { label: "ZCode", ...GREY, sticker: "vendors/zcode.webp", glyph: "Z" },
  workbuddy: { label: "WorkBuddy", ...SKY, sticker: "vendors/workbuddy.webp", glyph: "W" },
  factory: { label: "Factory Droid", ...PEACH, sticker: "vendors/factory.webp", glyph: "D" },
  craft: { label: "Craft Agents", ...LAVENDER, sticker: "vendors/craft.webp", glyph: "C" },
  crosery: { label: "Crosery Agent", ...ROSE, sticker: "vendors/crosery.webp", glyph: "C" },
  prime: { label: "Prime Agent", ...GREY, sticker: "vendors/prime.webp", glyph: "P" },
  kodu: { label: "Kodu", ...MINT, sticker: "vendors/kodu.webp", glyph: "K" },
  amp: { label: "Amp", ...PEACH, sticker: "vendors/amp.webp", glyph: "A" },
  crush: { label: "Crush", ...ROSE, sticker: "vendors/crush.webp", glyph: "C" },
  goose: { label: "Goose", ...BUTTER, sticker: "vendors/goose.webp", glyph: "G" },
  aider: { label: "Aider", ...MINT, sticker: "vendors/aider.webp", glyph: "A" },
  iflow: { label: "iFlow", ...SKY, sticker: "vendors/iflow.webp", glyph: "i" },
  deveco: { label: "DevEco Code", ...SKY, sticker: "vendors/deveco.webp", glyph: "D" },
};

export function resolveVendor(harness: string, isShell: boolean): VendorLook {
  if (isShell) {
    return { label: "终端", ...GREY, sticker: "vendors/shell.webp", glyph: ">_", mono: true };
  }
  const raw = (harness || "unknown").toLowerCase();
  const id = canonicalUnifloHarnessId(harness) ?? raw;
  const known = LOOKS[id];
  if (known) return known;
  // unknown.webp has a rose disc, so its tile is rose too.
  return {
    label: harness || "Agent",
    ...ROSE,
    sticker: "vendors/unknown.webp",
    glyph: (harness?.[0] ?? "?").toUpperCase(),
  };
}
