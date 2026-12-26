import { inferModelThinkingLevels, stripModelEffortSuffix, type AgentModelOption, type AgentThinkingLevel } from "@herdr-pocket/protocol";

/** Delay (ms) after Ctrl+E/Ctrl+U prompt-line reset so the TUI settles before `/model`. */
export const PROMPT_CLEAR_SETTLE_DELAY_MS = 45;
/** Delay (ms) between consecutive slash commands when a harness dispatches separate model + effort lines. */
export const INTER_COMMAND_DISPATCH_DELAY_MS = 200;
/** Delay (ms) between consecutive keyboard chord dispatches in interactive switch plans. */
export const INTER_KEY_CHORD_DELAY_MS = 120;
/**
 * Progressive screen-polling intervals (ms) after dispatching slash switch commands.
 * Starts fast on responsive terminals and extends smoothly under heavy host load
 * (1400ms total across 5 probes) instead of a single rigid wait.
 */
export const POST_SWITCH_POLL_INTERVALS_MS = [120, 200, 280, 360, 440] as const;
/** Maximum empty-screen probes on headless/blind transports with no readable TUI screen. */
export const POST_SWITCH_EMPTY_SCREEN_MAX_PROBES = 2;
/** Tail line window sampled after dispatching switch commands to detect panels or command errors. */
export const POST_SWITCH_SNAPSHOT_LINES = 30;
/** Maximum new non-empty lines examined for command-error diagnostics after a switch attempt. */
export const POST_SWITCH_ERROR_LINE_WINDOW = 6;

const AGY_FOLDED_EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;
const GEMINI_FOLDED_EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high)$/i;
const GEMINI_VERSIONED_ID_RE = /^gemini-(\d+(?:\.\d+)?)-(.+)$/i;
const GEMINI_VERSIONED_LABEL_RE = /^gemini\s+\d+(?:\.\d+)?\s+(.+)$/i;
const HYPHENATED_VERSION_RE = /(\d+)-(\d+)/g;

const EFFORT_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  minimal: "Minimal", low: "Low", medium: "Medium", high: "High",
  xhigh: "XHigh", max: "Max", ultra: "Ultra", none: "None", off: "Off", auto: "Auto",
};

const KNOWN_PICKER_ALIASES_BY_ID: Readonly<Record<string, readonly string[]>> = {
  "gemini-pro-orchestrator": ["Orchestrator (Carbon)"],
  "gemini-pro-orchestrator-carbon": ["Orchestrator (Carbon)"],
  "gemini-pro-orchestrator-neon": ["Orchestrator (Neon)"],
};

function titleCaseToken(token: string): string {
  const lower = token.toLowerCase();
  if (lower === "gpt") return "GPT";
  if (lower === "oss") return "OSS";
  if (lower === "ai") return "AI";
  if (lower === "pro") return "Pro";
  if (/^\d+(?:\.\d+)?[a-z]?$/i.test(token)) return token.toUpperCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function formatDisplayWithEffort(stem: string, effort?: string): string {
  const base = stem.replace(HYPHENATED_VERSION_RE, "$1.$2").split(/[-_\s]+/).filter(Boolean).map(titleCaseToken).join(" ");
  if (!effort) return base;
  return `${base} (${EFFORT_DISPLAY_LABELS[effort.toLowerCase()] ?? titleCaseToken(effort)})`;
}

export interface ModelPickerAliasOptions {
  harness: string;
  modelId: string;
  catalog?: readonly AgentModelOption[];
  localCodexModels?: readonly AgentModelOption[];
}

/**
 * Builds deduplicated display-name and version-stripped picker aliases for a target model ID
 * so interactive TUI pickers (e.g. `Gemini Neon (XHigh)` for `gemini-4-neon-xhigh`,
 * `Orchestrator (Carbon)` for `gemini-pro-orchestrator`, and catalog `label` entries)
 * match deterministically in `chooseVisible(..., { aliases })`.
 */
export function buildModelPickerAliases(opts: ModelPickerAliasOptions): string[] {
  const modelId = opts.modelId.trim();
  if (!modelId) return [];
  const hNorm = opts.harness.trim().toLowerCase();
  const seen = new Set<string>([modelId.toLowerCase()]);
  const aliases: string[] = [];
  const pushAlias = (candidate: string | undefined) => {
    const clean = candidate?.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    aliases.push(clean);
  };

  if (hNorm === "codex") {
    const localCodex = opts.localCodexModels ?? [];
    const target = stripModelEffortSuffix(modelId).toLowerCase();
    const found =
      localCodex.find((m) => m.id.toLowerCase() === target && m.thinkingLevels !== undefined) ??
      localCodex.find((m) => m.id.toLowerCase() === target);
    if (found?.label && !localCodex.some((m) => m.id !== found.id && m.label === found.label)) pushAlias(found.label);
    return aliases;
  }

  const lowerId = modelId.toLowerCase();
  const leafId = lowerId.includes("/") ? lowerId.slice(lowerId.lastIndexOf("/") + 1) : lowerId;
  const catalog = opts.catalog ?? [];
  const catalogHit = catalog.find((m) => m.id.toLowerCase() === lowerId);
  const fallbackStrippedAliases: string[] = [];
  if (catalogHit?.label) {
    const conflict = catalog.some((m) => m.id.toLowerCase() !== lowerId && m.label?.trim().toLowerCase() === catalogHit.label.trim().toLowerCase());
    if (!conflict) {
      pushAlias(catalogHit.label);
      const strippedLabel = GEMINI_VERSIONED_LABEL_RE.exec(catalogHit.label.trim());
      if (strippedLabel?.[1]) fallbackStrippedAliases.push(`Gemini ${strippedLabel[1].trim()}`);
    }
  }
  for (const alias of KNOWN_PICKER_ALIASES_BY_ID[leafId] ?? []) pushAlias(alias);

  const suffixMatch = AGY_FOLDED_EFFORT_SUFFIX_RE.exec(leafId);
  const stem = suffixMatch?.[1] ?? leafId;
  const effort = suffixMatch?.[2]?.toLowerCase();
  const geminiVersioned = GEMINI_VERSIONED_ID_RE.exec(leafId);
  if (geminiVersioned?.[2]) {
    // High priority first: preserve explicit version so dual-row menus (`Gemini 2.5 Pro` vs `Gemini Pro`) disambiguate cleanly.
    pushAlias(formatDisplayWithEffort(stem, effort));
    const strippedSlug = `gemini-${geminiVersioned[2]}`;
    const strippedSuffix = AGY_FOLDED_EFFORT_SUFFIX_RE.exec(strippedSlug);
    fallbackStrippedAliases.push(formatDisplayWithEffort(strippedSuffix?.[1] ?? strippedSlug, strippedSuffix?.[2]?.toLowerCase()));
    fallbackStrippedAliases.push(strippedSlug);
  } else if (
    hNorm === "antigravity" ||
    hNorm === "gemini" ||
    Boolean(effort && (leafId.startsWith("gemini-") || leafId.startsWith("claude-") || leafId.startsWith("gpt-")))
  ) {
    pushAlias(formatDisplayWithEffort(stem, effort));
  }
  for (const fallback of fallbackStrippedAliases) pushAlias(fallback);
  return aliases;
}

/** Resolves Antigravity/Gemini sibling effort-suffixed model IDs when a thinking level is requested. */
export async function resolveSiblingEffortModel(opts: {
  hNorm: string;
  modelId?: string;
  agentModel?: string;
  thinkingLevel?: string;
  cachedCatalog?: readonly AgentModelOption[];
  loadAgyCatalog: () => Promise<readonly AgentModelOption[]>;
}): Promise<{ modelId?: string; catalog?: readonly AgentModelOption[] }> {
  const { hNorm, thinkingLevel, agentModel } = opts;
  let modelId = opts.modelId;
  let catalog = opts.cachedCatalog;
  if (hNorm === "antigravity" && thinkingLevel) {
    const baseCandidate = modelId || agentModel?.trim() || "";
    const stemMatch = AGY_FOLDED_EFFORT_SUFFIX_RE.exec(baseCandidate);
    const stem = stemMatch?.[1] || baseCandidate;
    if (stem) {
      const cachedAgy = catalog ?? (stemMatch ? undefined : await opts.loadAgyCatalog().catch(() => []));
      if (cachedAgy?.length) catalog = cachedAgy;
      const targetLower = `${stem}-${thinkingLevel}`.toLowerCase();
      const exactSibling = cachedAgy?.find((m) => m.id.toLowerCase() === targetLower);
      const siblingId = exactSibling
        ? exactSibling.id
        : cachedAgy?.map((m) => m.effortModelMap?.[thinkingLevel as AgentThinkingLevel]).find((v) => v?.toLowerCase() === targetLower);
      if (siblingId) modelId = siblingId;
      else if (stemMatch && (!cachedAgy || cachedAgy.length === 0) && inferModelThinkingLevels("antigravity", baseCandidate).includes(thinkingLevel)) {
        modelId = `${stem}-${thinkingLevel}`;
      }
    }
  } else if (hNorm === "gemini" && thinkingLevel && !modelId && agentModel?.trim()) {
    const baseAgentModel = agentModel.trim();
    if (GEMINI_FOLDED_EFFORT_SUFFIX_RE.test(baseAgentModel) && ["low", "medium", "high"].includes(thinkingLevel)) {
      modelId = baseAgentModel.replace(GEMINI_FOLDED_EFFORT_SUFFIX_RE, `$1-${thinkingLevel}`);
    }
  }
  return { modelId, catalog };
}

export interface FoldedThinkingSwitchResolution {
  effectiveThinkingLevel: string | undefined;
  foldedThinkingIntoModelId: boolean;
  allowBlindLegacyEffortFallback: boolean;
}

/**
 * Determines whether `thinkingLevel` has already been folded into an effort-suffixed `modelId`
 * for `antigravity` or `gemini`, suppressing bogus `/effort` commands and unblocking `!effectiveThinkingLevel`
 * picker fallback while preserving `currentThinking` in the final receipt.
 */
export function resolveFoldedThinkingSwitch(opts: {
  hNorm: string;
  rawModelId?: string;
  resolvedModelId?: string;
  thinkingLevel?: string;
}): FoldedThinkingSwitchResolution {
  const { hNorm, rawModelId, resolvedModelId, thinkingLevel } = opts;
  if (!thinkingLevel || !resolvedModelId) {
    return { effectiveThinkingLevel: thinkingLevel, foldedThinkingIntoModelId: false, allowBlindLegacyEffortFallback: false };
  }
  const wantEffort = thinkingLevel.toLowerCase();
  if (hNorm === "gemini" && GEMINI_FOLDED_EFFORT_SUFFIX_RE.exec(resolvedModelId)?.[2]?.toLowerCase() === wantEffort) {
    return { effectiveThinkingLevel: undefined, foldedThinkingIntoModelId: true, allowBlindLegacyEffortFallback: false };
  }
  if (hNorm === "antigravity" && AGY_FOLDED_EFFORT_SUFFIX_RE.exec(resolvedModelId)?.[2]?.toLowerCase() === wantEffort) {
    return { effectiveThinkingLevel: undefined, foldedThinkingIntoModelId: true, allowBlindLegacyEffortFallback: !rawModelId };
  }
  return { effectiveThinkingLevel: thinkingLevel, foldedThinkingIntoModelId: false, allowBlindLegacyEffortFallback: false };
}

export interface PostSwitchPollResult {
  screen: string;
  openedPanel: boolean;
  errorLine?: string;
  probes: number;
}

function extractAddedScreenLines(beforeScreen: string, afterScreen: string): string {
  const beforeSet = new Set(beforeScreen.split("\n").map((l) => l.trim()).filter(Boolean));
  return afterScreen.split("\n").map((l) => l.trim()).filter((l) => l && !beforeSet.has(l)).slice(0, POST_SWITCH_ERROR_LINE_WINDOW).join("\n");
}

/**
 * Progressively polls the terminal snapshot after dispatching switch commands so slow/high-load
 * hosts catch late-rendering interactive pickers or errors without blocking fast/headless paths.
 */
export async function pollPostSwitchScreen(opts: {
  beforeScreen: string;
  readSnapshot: () => Promise<string>;
  endsInPanel: (screen: string) => boolean;
  isCommandErrorOutput: (text: string) => boolean;
  onSample?: (screen: string) => boolean;
  intervalsMs?: readonly number[];
  waitFn?: (ms: number) => Promise<void>;
}): Promise<PostSwitchPollResult> {
  const intervals = opts.intervalsMs ?? POST_SWITCH_POLL_INTERVALS_MS;
  const waitFn = opts.waitFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const beforeTrimmed = opts.beforeScreen.trim();
  let lastScreen = "";
  let probes = 0;

  for (const delayMs of intervals) {
    await waitFn(delayMs);
    probes += 1;
    const screen = await opts.readSnapshot().catch(() => "");
    lastScreen = screen;
    if (opts.endsInPanel(screen)) return { screen, openedPanel: true, probes };
    if (opts.onSample?.(screen)) return { screen, openedPanel: false, probes };
    if (screen && screen !== opts.beforeScreen) {
      const added = extractAddedScreenLines(opts.beforeScreen, screen);
      if (added && opts.isCommandErrorOutput(added)) {
        const lines = added.split("\n");
        const errorLine = lines.find((line) => opts.isCommandErrorOutput(line)) ?? lines[0];
        return { screen, openedPanel: false, errorLine, probes };
      }
    }
    if (!beforeTrimmed && !screen.trim() && probes >= POST_SWITCH_EMPTY_SCREEN_MAX_PROBES) break;
  }

  return { screen: lastScreen, openedPanel: false, probes };
}
