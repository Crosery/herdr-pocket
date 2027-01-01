import { useEffect, useMemo } from "react";
import {
  detectActiveShortcutSurface,
  getSurfaceExtraHints,
  isShortcutRelevantForSurface,
  SURFACE_LABELS,
  type ShortcutSurface,
} from "../lib/contextualShortcutHints";
import { ALL_SPACES_KEY, shellStore } from "./shellStore";
import {
  IS_MAC,
  SHORTCUT_CATEGORIES,
  keyChips,
  nextModifierSteps,
  shortcutsForChord,
  shortcutsMatchingChordPrefix,
  shortcutText,
  type ShortcutCategory,
  type ShortcutId,
  type ShortcutModifierChord,
} from "./shortcuts";
import { useActiveModifierChord } from "./useModifierHoldHints";

const SHORT_LABELS: Record<string, string> = {
  palette: "命令面板",
  shortcutHelp: "快捷键指南",
  jumpAgent: "跳 Agent / 搜索",
  jumpUrgent: "跳待办",
  settings: "设置",
  toggleTheme: "切主题",
  newSpace: "新空间",
  prevSpace: "上一空间",
  nextSpace: "下一空间",
  allSpaces: "全部空间",
  newAgent: "新终端",
  newAgentDialog: "新 Agent",
  closeTab: "关分屏/页",
  closeWholeTab: "关整页",
  nextTab: "下一标签",
  prevTab: "上一标签",
  jumpTabRange: "第 1–8 页",
  jumpLastTab: "最后标签",
  splitRight: "向右分屏",
  splitDown: "向下分屏",
  zoomPane: "最大化",
  equalizeSplits: "均分分屏",
  unsplitTab: "拆成独立页",
  focusPaneLeft: "左分屏",
  focusPaneRight: "右分屏",
  focusPaneUp: "上分屏",
  focusPaneDown: "下分屏",
  swapPaneLeft: "左交换",
  swapPaneRight: "右交换",
  swapPaneUp: "上交换",
  swapPaneDown: "下交换",
  toggleSidebar: "侧栏",
  togglePanel: "文件面板",
  toggleGit: "Git",
  toggleBrowser: "浏览器",
  assistant: "小羊",
  openTasks: "任务",
  togglePaneMode: "对话/终端",
  terminalSearch: "终端搜索",
  terminalZoom: "终端缩放",
  saveFile: "保存文件",
  focusComposer: "输入框",
  openModelPicker: "切模型",
  openThinkingPicker: "思考强度",
  openUsageCard: "用量统计",
  interruptAgent: "中断回复",
};

const PRIORITY_IDS: ShortcutId[] = [
  "splitRight",
  "newAgent",
  "closeTab",
  "toggleSidebar",
  "togglePanel",
  "palette",
  "jumpAgent",
  "togglePaneMode",
  "splitDown",
  "zoomPane",
  "closeWholeTab",
  "nextTab",
  "jumpUrgent",
  "toggleGit",
  "assistant",
  "openTasks",
  "focusPaneLeft",
  "focusPaneRight",
  "equalizeSplits",
  "prevSpace",
  "nextSpace",
  "openModelPicker",
  "toggleBrowser",
  "swapPaneLeft",
  "swapPaneRight",
  "swapPaneUp",
  "swapPaneDown",
  "unsplitTab",
  "shortcutHelp",
];

const PRIORITY_RANK = new Map<ShortcutId, number>(PRIORITY_IDS.map((id, i) => [id, i]));

const STEP_SUMMARY: Record<ShortcutModifierChord, string> = {
  Mod: "常用操作",
  "Mod+Shift": "分屏/标签/主题",
  "Mod+Alt": "空间/焦点/模型",
  "Mod+Alt+Shift": "交换/拆分分屏",
};

function layerStepSummary(chord: ShortcutModifierChord, surface: ShortcutSurface): string {
  if (chord === "Mod+Shift") {
    if (surface === "assistant" || surface === "settings" || surface === "usage") return "导航/主题";
    if (surface === "tasks") return "导航/创建";
    if (surface === "files" || surface === "browser") return "分屏/标签";
    return STEP_SUMMARY[chord];
  }
  if (chord === "Mod+Alt") {
    if (surface === "assistant" || surface === "usage") return "模型/用量";
    return STEP_SUMMARY[chord];
  }
  return STEP_SUMMARY[chord];
}
const HUD_RAIL_LIMIT_MOD = 7;
const HUD_RAIL_LIMIT_SUBCHORD = 6;

export interface ChordHudItem {
  id: string;
  key: string;
  label: string;
  exact: boolean;
  when?: string;
}

export interface ChordSheetGroup {
  category: ShortcutCategory | "context";
  label: string;
  items: ChordHudItem[];
}

export interface ChordHudModel {
  chord: ShortcutModifierChord;
  surface?: ShortcutSurface;
  surfaceLabel?: string;
  modChips: string[];
  railItems: ChordHudItem[];
  sheetGroups: ChordSheetGroup[];
  exactTotalCount: number;
  steps: Array<{
    addChip: string;
    targetChord: ShortcutModifierChord;
    count: number;
    sampleLabels: string[];
    hint: string;
  }>;
  helpKey: string;
}

/**
 * Full-coverage model builder for the hold-Command HUD + complete grouped cheat sheet.
 * Every shortcut whose primary or alt chord equals `chord` is guaranteed to appear in
 * `sheetGroups` with zero truncation.
 */
export function buildChordHudModel(
  chord: ShortcutModifierChord,
  isMac = IS_MAC,
): ChordHudModel {
  const modChips = keyChips(chord.split("+"));

  const exactEntries = shortcutsForChord(chord);
  const exactByCategory = new Map<ShortcutCategory, ChordHudItem[]>();
  for (const entry of exactEntries) {
    const list = exactByCategory.get(entry.shortcut.category) ?? [];
    list.push({
      id: entry.shortcut.id,
      key: entry.actionChip,
      label: SHORT_LABELS[entry.shortcut.id] ?? entry.shortcut.label,
      exact: true,
      when: entry.shortcut.when,
    });
    exactByCategory.set(entry.shortcut.category, list);
  }
  const sheetGroups: ChordSheetGroup[] = SHORTCUT_CATEGORIES.map((cat) => ({
    category: cat.id,
    label: cat.label,
    items: exactByCategory.get(cat.id) ?? [],
  })).filter((g) => g.items.length > 0);

  const matching = shortcutsMatchingChordPrefix(chord, isMac).filter((entry) => !entry.shortcut.helpOnly);
  matching.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    const ra = PRIORITY_RANK.get(a.shortcut.id) ?? 999;
    const rb = PRIORITY_RANK.get(b.shortcut.id) ?? 999;
    if (ra !== rb) return ra - rb;
    return 0;
  });
  const maxRailItems = chord === "Mod" ? HUD_RAIL_LIMIT_MOD : HUD_RAIL_LIMIT_SUBCHORD;
  const railItems: ChordHudItem[] = matching.slice(0, maxRailItems).map((item) => ({
    id: item.shortcut.id,
    key: item.actionChip,
    label: SHORT_LABELS[item.shortcut.id] ?? item.shortcut.label,
    exact: item.exact,
    when: item.shortcut.when,
  }));

  const steps = nextModifierSteps(chord, isMac).map((s) => ({
    ...s,
    hint: STEP_SUMMARY[s.targetChord],
  }));

  return {
    chord,
    modChips,
    railItems,
    sheetGroups,
    exactTotalCount: exactEntries.length,
    steps,
    helpKey: shortcutText("shortcutHelp"),
  };
}

/**
 * Context-aware hold-Command HUD model builder: filters shortcuts down to only those
 * genuinely relevant for the active `surface`, and appends native platform extra hints
 * (e.g. `⌥1–9` / `⌥[` / `⌥]` on Assistant macOS; `Alt+1–9` on Windows/Linux).
 */
export function buildContextualChordHudModel(
  chord: ShortcutModifierChord,
  surface: ShortcutSurface,
  isMac = IS_MAC,
): ChordHudModel {
  const modChips = keyChips(chord.split("+"));
  const extraHints = getSurfaceExtraHints(surface, chord, isMac);

  const exactEntries = shortcutsForChord(chord).filter((entry) =>
    isShortcutRelevantForSurface(entry.shortcut.id, surface),
  );
  const exactByCategory = new Map<ShortcutCategory, ChordHudItem[]>();
  for (const entry of exactEntries) {
    const list = exactByCategory.get(entry.shortcut.category) ?? [];
    list.push({
      id: entry.shortcut.id,
      key: entry.actionChip,
      label: SHORT_LABELS[entry.shortcut.id] ?? entry.shortcut.label,
      exact: true,
      when: entry.shortcut.when,
    });
    exactByCategory.set(entry.shortcut.category, list);
  }

  const sheetGroups: ChordSheetGroup[] = [];
  if (extraHints.length > 0) {
    sheetGroups.push({
      category: "context",
      label: "当前页专属",
      items: extraHints.map((item) => ({
        id: item.id,
        key: item.key,
        label: item.label,
        exact: true,
      })),
    });
  }
  for (const cat of SHORTCUT_CATEGORIES) {
    const items = exactByCategory.get(cat.id);
    if (items && items.length > 0) {
      sheetGroups.push({ category: cat.id, label: cat.label, items });
    }
  }

  const matching = shortcutsMatchingChordPrefix(chord, isMac).filter(
    (entry) => !entry.shortcut.helpOnly && isShortcutRelevantForSurface(entry.shortcut.id, surface),
  );
  matching.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    const ra = PRIORITY_RANK.get(a.shortcut.id) ?? 999;
    const rb = PRIORITY_RANK.get(b.shortcut.id) ?? 999;
    if (ra !== rb) return ra - rb;
    return 0;
  });

  const maxRailItems = chord === "Mod" ? HUD_RAIL_LIMIT_MOD : HUD_RAIL_LIMIT_SUBCHORD;
  const railExtra: ChordHudItem[] = extraHints.map((h) => ({
    id: h.id,
    key: h.key,
    label: h.label,
    exact: true,
  }));
  const railItems: ChordHudItem[] = [
    ...railExtra,
    ...matching.slice(0, Math.max(0, maxRailItems - railExtra.length)).map((item) => ({
      id: item.shortcut.id,
      key: item.actionChip,
      label: SHORT_LABELS[item.shortcut.id] ?? item.shortcut.label,
      exact: item.exact,
      when: item.shortcut.when,
    })),
  ];

  // Only show modifier layer steps that actually have relevant shortcuts on this surface.
  const steps = nextModifierSteps(chord, isMac)
    .map((s) => {
      const relevantCount = shortcutsForChord(s.targetChord).filter((entry) =>
        isShortcutRelevantForSurface(entry.shortcut.id, surface),
      ).length;
      return {
        ...s,
        count: relevantCount,
        hint: layerStepSummary(s.targetChord, surface),
      };
    })
    .filter((s) => s.count > 0);

  return {
    chord,
    surface,
    surfaceLabel: SURFACE_LABELS[surface],
    modChips,
    railItems,
    sheetGroups,
    exactTotalCount: exactEntries.length + extraHints.length,
    steps,
    helpKey: shortcutText("shortcutHelp"),
  };
}

function useActiveShortcutSurface(override?: ShortcutSurface): ShortcutSurface {
  const derived = shellStore.use((s) => {
    const scopeKey = s.selectedSpace ?? ALL_SPACES_KEY;
    const activeTabId = s.active ?? s.activeBySpace[scopeKey] ?? null;
    const activeTab = activeTabId ? s.tabs.find((t) => t.id === activeTabId) : undefined;
    const domSurface =
      typeof document !== "undefined" ? document.documentElement.dataset.activeSurfaceOverride : undefined;
    return detectActiveShortcutSurface({
      workbenchMode: s.workbenchMode,
      settingsSection: s.settings,
      browserHubOpen: s.browserHubOpen,
      hasAssistantInlineBrowser: Boolean(s.assistantInlineBrowser),
      activeTabKind: activeTab?.kind ?? null,
      activePaneMode: activeTab && activeTab.kind === "agent" ? activeTab.mode ?? "chat" : null,
      domSurface,
    });
  });

  const surface = override ?? derived;

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.dataset.activeSurface = surface;
  }, [surface]);

  return surface;
}

/**
 * Context-aware floating hold-Command (`⌘` / `Ctrl`) guide bar & grouped cheat sheet.
 * Automatically detects the active surface from `shellStore` (no parent prop threading needed),
 * filters out irrelevant shortcuts, renders native platform keycap glyphs, and sits cleanly on
 * the centralized `--z-tour` layer above popovers/dropdowns/modals. Always `pointer-events: none`.
 */
export function ModifierChordHud({
  surfaceOverride,
  chordOverride,
}: {
  surfaceOverride?: ShortcutSurface;
  chordOverride?: ShortcutModifierChord | null;
} = {}) {
  const activeChord = useActiveModifierChord();
  const chord = chordOverride !== undefined ? chordOverride : activeChord;
  const surface = useActiveShortcutSurface(surfaceOverride);

  const model = useMemo(
    () => (chord ? buildContextualChordHudModel(chord, surface, IS_MAC) : null),
    [chord, surface],
  );

  if (!chord || !model) return null;

  return (
    <>
      <div
        className="v3-chord-sheet"
        data-chord={chord}
        data-surface={surface}
        data-testid="modifier-chord-sheet"
        aria-hidden="true"
      >
        <div className="v3-chord-sheet-card">
          <div className="v3-chord-sheet-head">
            <div className="v3-chord-mods">
              {model.modChips.map((chip) => (
                <kbd key={chip} className="v3-chord-cap is-held">
                  {chip}
                </kbd>
              ))}
              {model.surfaceLabel ? (
                <span className="v3-chord-surface-pill" data-testid="modifier-chord-surface-pill">
                  {model.surfaceLabel}
                </span>
              ) : null}
              <span className="v3-chord-sheet-title">{STEP_SUMMARY[chord]}</span>
              <span className="v3-chord-sheet-count mono num">{model.exactTotalCount} 项</span>
            </div>
            <div className="v3-chord-sheet-layers">
              {model.steps.map((step) => (
                <span key={step.targetChord} className="v3-chord-step">
                  <span>+</span>
                  <kbd className="v3-chord-cap is-next">{step.addChip}</kbd>
                  <span className="v3-chord-step-label">{step.hint}</span>
                  <span className="v3-chord-layer-count mono num">{step.count}</span>
                </span>
              ))}
              <span className="v3-chord-step-label">{model.helpKey} 全部快捷键</span>
            </div>
          </div>
          {model.sheetGroups.length > 0 ? (
            <div className="v3-chord-sheet-grid">
              {model.sheetGroups.map((group) => (
                <div key={group.category} className="v3-chord-sheet-col">
                  <div className="v3-chord-sheet-cat">{group.label}</div>
                  <div className="v3-chord-sheet-list">
                    {group.items.map((item) => (
                      <span key={item.id} className="v3-chord-sheet-item">
                        <kbd className="v3-chord-key">{item.key}</kbd>
                        <span className="v3-chord-sheet-label">{item.label}</span>
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="v3-chord-sheet-empty">
              当前层没有专属快捷键 · 按 {model.helpKey} 查看全部
            </div>
          )}
        </div>
      </div>

      <div
        className="v3-chord-hud"
        data-chord={chord}
        data-surface={surface}
        role="status"
        aria-live="off"
      >
        <div className="v3-chord-mods" aria-label="当前按住的修饰键">
          {model.modChips.map((chip) => (
            <kbd key={chip} className="v3-chord-cap is-held">
              {chip}
            </kbd>
          ))}
          {model.surfaceLabel ? (
            <span className="v3-chord-surface-pill is-compact">{model.surfaceLabel}</span>
          ) : null}
        </div>
        <div className="v3-chord-items">
          {model.railItems.map((item) => (
            <span key={item.id} className={`v3-chord-item${item.exact ? "" : " is-subchord"}`}>
              <kbd className="v3-chord-key">{item.key}</kbd>
              <span>{item.label}</span>
            </span>
          ))}
        </div>
        <div className="v3-chord-next">
          {model.steps.slice(0, 2).map((step) => (
            <span key={step.targetChord} className="v3-chord-step">
              <span>+</span>
              <kbd className="v3-chord-cap is-next">{step.addChip}</kbd>
              <span className="v3-chord-step-label">{step.hint}</span>
            </span>
          ))}
          <span className="v3-chord-step">
            <span className="v3-chord-step-label">{model.helpKey} 全部</span>
          </span>
        </div>
      </div>
    </>
  );
}
