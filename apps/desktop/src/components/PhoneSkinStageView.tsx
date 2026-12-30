/** Local appearance sampler. Illustration and gestures never read or send real messages. */
import { memo, useMemo, type KeyboardEvent } from "react";
import { Check, ChevronLeft, ChevronRight, Eye, MessageCirclePlus, Moon, Sun } from "lucide-react";
import { assetUrl } from "../lib/bridge";
import {
  BUILTIN_PHONE_SKINS,
  PHONE_CHARM_OPTIONS,
  PHONE_FRAME_FINISH_OPTIONS,
  PHONE_WALLPAPER_OPTIONS,
  STANDARD_PHONE_SKIN_ID,
  buildPhoneSkinCssVars,
  type PhoneCharmId,
  type PhoneFrameFinishId,
  type PhoneSkinDefinition,
  type PhoneWallpaperId,
  type ResolvedPhoneSkinCustomization,
} from "../lib/phoneSkinStore";
import { PhoneCharmHardware, PhoneWallpaperLayer } from "./PhoneSkinScene";
import { PocketButton, PocketIconButton } from "./PocketUI";

export type StudioTabId = "preset" | "wallpaper" | "finish" | "charm";

export interface PhoneDynamicMaterialStageProps {
  activeTab: StudioTabId;
  isStandard?: boolean;
  isPreviewing?: boolean;
  skin: PhoneSkinDefinition;
  customization: ResolvedPhoneSkinCustomization;
  dark: boolean;
  assistantName: string;
  avatarSrc?: string;
  isHoldingOriginal: boolean;
  simulateSignal: number;
  onToggleDark: () => void;
  onBeginHoldOriginal: () => void;
  onEndHoldOriginal: () => void;
  onSimulatePing: () => void;
}

// Keep the stage's machine-readable catalog coordinates separate from the
// translated name. Presets carry their full serial, parts just the variant.
const MATERIAL_FAMILY: Record<StudioTabId, string> = {
  preset: "LOOK", wallpaper: "WP", finish: "FN", charm: "CH",
};

function stageCoordinate(tab: StudioTabId, skin: PhoneSkinDefinition, parts: ResolvedPhoneSkinCustomization) {
  const code = tab === "preset" ? skin.code
    : tab === "wallpaper" ? PHONE_WALLPAPER_OPTIONS.find(item => item.id === parts.wallpaper)?.code
    : tab === "finish" ? PHONE_FRAME_FINISH_OPTIONS.find(item => item.id === parts.frameFinish)?.code
    : PHONE_CHARM_OPTIONS.find(item => item.id === parts.charm)?.code;
  if (!code) return undefined;
  return [MATERIAL_FAMILY[tab], tab === "preset" ? code : code.split("-").at(-1)].join(" // ");
}

export const PhoneDynamicMaterialStage = memo(function PhoneDynamicMaterialStage({
  activeTab,
  isStandard = false,
  isPreviewing = false,
  skin,
  customization,
  dark,
  assistantName,
  avatarSrc,
  isHoldingOriginal,
  simulateSignal,
  onToggleDark,
  onBeginHoldOriginal,
  onEndHoldOriginal,
  onSimulatePing,
}: PhoneDynamicMaterialStageProps) {
  const skinVars = useMemo(
    () => isStandard ? undefined : buildPhoneSkinCssVars(skin, dark, customization),
    [isStandard, skin, dark, customization],
  );
  const portrait = avatarSrc || assetUrl("companions/color-xiaoyang/default.webp");
  const charm = isStandard ? "none" : customization.charm;
  const toneAction = dark ? "切换到浅色预览" : "切换到深色预览";
  const reply = simulateSignal === 0 ? "去海边走走吧，傍晚还能看日落。"
    : simulateSignal % 2 ? "记得带件薄外套，海边风大。" : "还有相机，别忘了带上。";

  return (
    <div
      className={`psg-dyn-stage is-mode-${activeTab}${isStandard ? " is-standard" : ""}`}
      data-testid="dressup-dynamic-stage"
      data-stage-mode={activeTab}
      data-material={isStandard ? STANDARD_PHONE_SKIN_ID : stageCoordinate(activeTab, skin, customization)}
      data-skin={isStandard ? STANDARD_PHONE_SKIN_ID : skin.id}
      data-finish={isStandard ? "standard" : customization.frameFinish}
      data-wallpaper={isStandard ? "standard" : customization.wallpaper}
      data-charm={charm}
      data-theme-tone={dark ? "dark" : "light"}
      style={skinVars}
    >
      {!isStandard && <PhoneWallpaperLayer wallpaper={customization.wallpaper} className="psg-dyn-wallpaper" />}

      <div className="psg-dyn-tools" role="group" aria-label="外观预览控制">
        <span className="psg-example-title">消息示例</span>
        <PocketIconButton
          className="psg-hud-key"
          data-testid="dressup-simulate-incoming"
          aria-label="模拟来信"
          title="模拟来信"
          onClick={onSimulatePing}
        >
          <MessageCirclePlus size={16} aria-hidden="true" />
        </PocketIconButton>
        <PocketIconButton
          className="psg-hud-key"
          data-testid="dressup-theme-flip"
          aria-label={toneAction}
          title={toneAction}
          onClick={onToggleDark}
        >
          {dark ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
        </PocketIconButton>
        <PocketIconButton
          className="psg-hud-key"
          data-testid="dressup-hold-original"
          disabled={!isPreviewing}
          aria-label="按住看原样"
          title="按住看原样"
          aria-pressed={isHoldingOriginal}
          onPointerDown={e => {
            if (!e.isPrimary || e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            onBeginHoldOriginal();
          }}
          onPointerUp={onEndHoldOriginal}
          onLostPointerCapture={onEndHoldOriginal}
          onPointerCancel={onEndHoldOriginal}
          onBlur={onEndHoldOriginal}
          onContextMenu={e => e.preventDefault()}
          onKeyDown={e => {
            if (e.key === " " || e.key === "Enter") {
              e.preventDefault();
              if (!e.repeat) onBeginHoldOriginal();
            }
          }}
          onKeyUp={e => {
            if (e.key === " " || e.key === "Enter") onEndHoldOriginal();
          }}
        >
          <Eye size={16} aria-hidden="true" />
        </PocketIconButton>
      </div>

      <div className="psg-dyn-canvas" data-testid={activeTab === "wallpaper" ? "dressup-stage-wallpaper-canvas" : undefined}>
        <div className="psg-sample-thread">
          {activeTab === "finish" && (
            <div className="psg-finish-sample" data-testid="dressup-stage-finish-macro" aria-hidden="true" />
          )}
          <div className="psg-sample-line is-mine">
            <span className="psg-sample-text">周末想出去散散心。</span>
          </div>
          <div className="psg-sample-line is-middle">
            <img className="psg-sample-avatar" src={portrait} alt="" />
            <div className="psg-sample-replies">
              <span className="psg-sample-text" data-testid="dressup-stage-incoming-bubble">想离城市近一点，还是远一点？</span>
            </div>
          </div>
          <div className="psg-sample-line is-mine is-middle">
            <span className="psg-sample-text">有海风就好。</span>
          </div>
          <div className="psg-sample-line">
            <img className="psg-sample-avatar" src={portrait} alt={assistantName} />
            <div className="psg-sample-replies" aria-live="polite">
              <span key={simulateSignal} className={`psg-sample-text${simulateSignal ? " is-arriving" : ""}`}>{reply}</span>
            </div>
          </div>
          {activeTab === "charm" && (
            <div className="psg-charm-sample" data-testid="dressup-stage-charm-macro" aria-hidden="true">
              {charm !== "none" && <PhoneCharmHardware charm={charm} standalone />}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

export interface PhoneSpecimenDeckProps {
  activeTab: StudioTabId;
  isStandard?: boolean;
  isPreviewing?: boolean;
  isHoldingOriginal?: boolean;
  effectiveSkin: PhoneSkinDefinition;
  effectiveCustom: ResolvedPhoneSkinCustomization;
  previewDark: boolean;
  compact: boolean;
  onSelectSkin: (skinId: string) => void;
  onSelectWallpaper: (id: PhoneWallpaperId) => void;
  onSelectFinish: (id: PhoneFrameFinishId) => void;
  onSelectCharm: (id: PhoneCharmId) => void;
}

interface Swatch {
  id: string;
  name: string;
  code?: string;
  testId: string;
  background: string;
  color?: string;
  wallpaper?: PhoneWallpaperId;
  charm?: PhoneCharmId;
  bubbles?: readonly [string, string];
  select: () => void;
}

function swatches({
  activeTab, effectiveSkin, previewDark,
  onSelectSkin, onSelectWallpaper, onSelectFinish, onSelectCharm,
}: PhoneSpecimenDeckProps): Swatch[] {
  const palette = previewDark ? effectiveSkin.dark : effectiveSkin.light;
  switch (activeTab) {
    case "preset":
      return [
        {
          id: STANDARD_PHONE_SKIN_ID,
          name: "原生默认",
          testId: "dressup-skin-standard",
          background: "var(--sample-soft)",
          bubbles: ["var(--sample-tint)", "var(--sample-action)"],
          select: () => onSelectSkin(STANDARD_PHONE_SKIN_ID),
        },
        ...BUILTIN_PHONE_SKINS.map((skin): Swatch => {
          const p = previewDark ? skin.dark : skin.light;
          return {
            id: skin.id,
            name: skin.name,
            code: skin.code,
            testId: `dressup-skin-${skin.id}`,
            background: p.shell,
            bubbles: [p.bubbleExt, p.bubbleOwner],
            select: () => onSelectSkin(skin.id),
          };
        }),
      ];
    case "wallpaper":
      return PHONE_WALLPAPER_OPTIONS.map(w => ({
        id: w.id, name: w.name, testId: `dressup-wallpaper-${w.id}`,
        wallpaper: w.id, background: palette.screen, color: palette.ink,
        select: () => onSelectWallpaper(w.id),
      }));
    case "finish":
      return PHONE_FRAME_FINISH_OPTIONS.map(f => ({
        id: f.id, name: f.name, testId: `dressup-finish-${f.id}`,
        background: previewDark ? f.darkShell : f.lightShell, color: f.swatch,
        select: () => onSelectFinish(f.id),
      }));
    case "charm":
      return PHONE_CHARM_OPTIONS.map(c => ({
        id: c.id, name: c.name, testId: `dressup-charm-${c.id}`,
        charm: c.id, background: palette.surfaceSoft, color: palette.ink,
        select: () => onSelectCharm(c.id),
      }));
  }
}

const PLAIN_PART: Record<StudioTabId, string> = {
  preset: "原生默认", wallpaper: "纯色", finish: "原生边框", charm: "无挂件",
};

export const PhoneSpecimenDeck = memo(function PhoneSpecimenDeck(props: PhoneSpecimenDeckProps) {
  const {
    activeTab, isStandard, effectiveSkin, effectiveCustom, compact, isPreviewing, isHoldingOriginal,
  } = props;
  const items = swatches(props);
  const activeId = isStandard
    ? activeTab === "charm" ? "none" : STANDARD_PHONE_SKIN_ID
    : activeTab === "preset" ? effectiveSkin.id
    : activeTab === "wallpaper" ? effectiveCustom.wallpaper
    : activeTab === "finish" ? effectiveCustom.frameFinish : effectiveCustom.charm;
  const idx = items.findIndex(item => item.id === activeId);
  const active = items[idx];
  const name = active?.name ?? PLAIN_PART[activeTab];
  const prev = items[idx <= 0 ? items.length - 1 : idx - 1]!;
  const next = items[(idx + 1) % items.length]!;
  const previewing = isPreviewing && !isHoldingOriginal;
  const status = isHoldingOriginal ? "原样" : previewing ? "预览中" : "当前";
  const selection = active?.code ? `${name}（${active.code}）` : name;
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const item = event.key === "ArrowLeft" ? prev : next;
    item.select();
    if (event.target instanceof Element && event.target.closest(".psg-index-rail")) {
      const index = items.indexOf(item);
      event.currentTarget.querySelectorAll<HTMLButtonElement>(".psg-index-rail button")[index]?.focus();
    }
  };

  return (
    <div className={`psg-specimen-wrap${compact ? " is-compact" : " is-modal"}`} onKeyDown={handleKeyDown}>
      <div className="psg-specimen-carousel" role="group" aria-label="切换外观">
        <PocketIconButton
          className="psg-step"
          data-testid="dressup-specimen-prev"
          aria-label={`上一项：${prev.name}`}
          onClick={prev.select}
        >
          <ChevronLeft size={18} aria-hidden="true" />
        </PocketIconButton>
        <div
          className="psg-specimen-card"
          data-testid="dressup-specimen-active"
          tabIndex={0}
          role="status"
          aria-atomic="true"
          aria-label={`${status}：${name}，用左右方向键切换`}
        >
          <strong className="truncate">{name}</strong>
          <span className="psg-specimen-state">
            {!isHoldingOriginal && !previewing && <Check size={13} aria-hidden="true" />}
            {status}
          </span>
        </div>
        <PocketIconButton
          className="psg-step"
          data-testid="dressup-specimen-next"
          aria-label={`下一项：${next.name}`}
          onClick={next.select}
        >
          <ChevronRight size={18} aria-hidden="true" />
        </PocketIconButton>
      </div>

      <div className="psg-index-rail" role="group" aria-label="选择外观">
        {items.map(item => (
          <PocketButton
            key={item.id}
            variant="ghost"
            aria-pressed={item.id === activeId}
            aria-label={item.id === activeId ? `当前选中：${selection}` : item.name}
            title={item.name}
            data-testid={item.testId}
            className="psg-index-chip"
            onClick={item.select}
          >
            <span className="psg-index-swatch" style={{ background: item.background, color: item.color }} aria-hidden="true">
              {item.bubbles && <span className="psg-swatch-pair">
                <i style={{ background: item.bubbles[0] }} />
                <i style={{ background: item.bubbles[1] }} />
              </span>}
              {item.wallpaper && <PhoneWallpaperLayer wallpaper={item.wallpaper} className="psg-index-wp-svg" />}
              {activeTab === "finish" && <span className="psg-index-glint" />}
              {item.charm && <PhoneCharmHardware charm={item.charm} standalone />}
            </span>
          </PocketButton>
        ))}
      </div>
    </div>
  );
});
