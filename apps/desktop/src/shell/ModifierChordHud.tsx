import { useMemo } from "react";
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
  Mod: "基础导航",
  "Mod+Shift": "分屏/标签/主题",
  "Mod+Alt": "空间/焦点/模型",
  "Mod+Alt+Shift": "交换/拆分分屏",
};

const HUD_RAIL_LIMIT_MOD = 7;
const HUD_RAIL_LIMIT_SUBCHORD = 6;

export interface ChordHudItem {
  id: ShortcutId;
  key: string;
  label: string;
  exact: boolean;
  when?: string;
}

export interface ChordSheetGroup {
  category: ShortcutCategory;
  label: string;
  items: ChordHudItem[];
}

export interface ChordHudModel {
  chord: ShortcutModifierChord;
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
 * Pure model builder for the hold-Command HUD + full-coverage floating cheat sheet.
 * Every shortcut whose primary or alt chord equals `chord` (including range/context entries)
 * is guaranteed to appear in `sheetGroups` with zero truncation.
 */
export function buildChordHudModel(
  chord: ShortcutModifierChord,
  isMac = IS_MAC,
): ChordHudModel {
  const modChips = keyChips(chord.split("+"));

  // Full exact list for the currently held modifier chord (0 shortcuts dropped!)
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

  // Compact bottom 28px rail highlights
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
 * Floating bottom chord guide bar + complete grouped cheat sheet shown while holding ⌘ / Ctrl
 * and narrowing live as second/third modifiers (⇧ / ⌥) are added or released. Always pointer-events: none.
 */
export function ModifierChordHud() {
  const chord = useActiveModifierChord();

  const model = useMemo(() => (chord ? buildChordHudModel(chord) : null), [chord]);

  if (!chord || !model) return null;

  return (
    <>
      <div
        className="v3-chord-sheet"
        data-chord={chord}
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
              <span className="v3-chord-sheet-title">{STEP_SUMMARY[chord]}</span>
              <span className="v3-chord-sheet-count mono num">{model.exactTotalCount} 项</span>
            </div>
            {model.steps.length > 0 ? (
              <div className="v3-chord-sheet-layers">
                {model.steps.map((step) => (
                  <span key={step.targetChord} className="v3-chord-step">
                    <span>+</span>
                    <kbd className="v3-chord-cap is-next">{step.addChip}</kbd>
                    <span className="v3-chord-step-label">
                      {step.hint}
                    </span>
                    <span className="v3-chord-layer-count mono num">{step.count}</span>
                  </span>
                ))}
              </div>
            ) : (
              <span className="v3-chord-step-label">{model.helpKey} 完整列表</span>
            )}
          </div>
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
        </div>
      </div>

      <div className="v3-chord-hud" data-chord={chord} role="status" aria-live="off">
        <div className="v3-chord-mods" aria-label="当前按住的修饰键">
          {model.modChips.map((chip) => (
            <kbd key={chip} className="v3-chord-cap is-held">
              {chip}
            </kbd>
          ))}
        </div>
        <div className="v3-chord-items">
          {model.railItems.map((item) => (
            <span key={item.id} className={`v3-chord-item${item.exact ? "" : " is-subchord"}`}>
              <kbd className="v3-chord-key">{item.key}</kbd>
              <span>{item.label}</span>
            </span>
          ))}
        </div>
        {model.steps.length > 0 ? (
          <div className="v3-chord-next">
            {model.steps.map((step) => (
              <span key={step.targetChord} className="v3-chord-step">
                <span>+</span>
                <kbd className="v3-chord-cap is-next">{step.addChip}</kbd>
                <span className="v3-chord-step-label">{step.hint}</span>
              </span>
            ))}
          </div>
        ) : (
          <div className="v3-chord-next">
            <span className="v3-chord-step">
              <span className="v3-chord-step-label">{model.helpKey} 完整列表</span>
            </span>
          </div>
        )}
      </div>
    </>
  );
}
