/**
 * Borderless Dynamic Framing Material Stage (`PhoneDynamicMaterialStage`) and
 * Physical Specimen Slice Carousel (`PhoneSpecimenDeck`) for the Phone Dress-Up Studio.
 *
 * Purely local preview surface:
 * - Zero connection to live inbox stores or external URLs.
 * - Adapts framing dynamically across `preset` | `wallpaper` | `finish` | `charm`.
 * - Full keyboard ArrowLeft/ArrowRight support and zero-scroll direct access to all swatches.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { BellRing, Check, ChevronLeft, ChevronRight, Eye, Moon, Sun } from "lucide-react";
import { assetUrl } from "../lib/bridge";
import {
  BUILTIN_PHONE_SKINS,
  PHONE_CHARM_OPTIONS,
  PHONE_FRAME_FINISH_OPTIONS,
  PHONE_WALLPAPER_OPTIONS,
  buildPhoneSkinCssVars,
  type PhoneCharmId,
  type PhoneFrameFinishId,
  type PhoneSkinDefinition,
  type PhoneWallpaperId,
  type ResolvedPhoneSkinCustomization,
} from "../lib/phoneSkinStore";
import { PhoneCharmHardware, PhoneWallpaperLayer } from "./PhoneSkinScene";

export type StudioTabId = "preset" | "wallpaper" | "finish" | "charm";

export interface PhoneDynamicMaterialStageProps {
  activeTab: StudioTabId;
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

function formatTelemetryCode(prefix: string, rawCode: string): string {
  const num = rawCode.split("-")[1] ?? "01";
  return `${prefix} // ${num}`;
}

export const PhoneDynamicMaterialStage = memo(function PhoneDynamicMaterialStage({
  activeTab,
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
  const [pingActive, setPingActive] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (simulateSignal <= 0) return;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setPingActive(true);
    timerRef.current = window.setTimeout(() => {
      setPingActive(false);
      timerRef.current = null;
    }, 3200);
  }, [simulateSignal]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const skinVars = useMemo(
    () => buildPhoneSkinCssVars(skin, dark, customization),
    [skin, dark, customization],
  );

  const wallpaperOpt = useMemo(
    () => PHONE_WALLPAPER_OPTIONS.find((w) => w.id === customization.wallpaper) ?? PHONE_WALLPAPER_OPTIONS[0]!,
    [customization.wallpaper],
  );
  const finishOpt = useMemo(
    () => PHONE_FRAME_FINISH_OPTIONS.find((f) => f.id === customization.frameFinish) ?? PHONE_FRAME_FINISH_OPTIONS[0]!,
    [customization.frameFinish],
  );
  const charmOpt = useMemo(
    () => PHONE_CHARM_OPTIONS.find((c) => c.id === customization.charm) ?? PHONE_CHARM_OPTIONS[0]!,
    [customization.charm],
  );

  const defaultPortrait = useMemo(() => assetUrl("companions/color-xiaoyang/default.webp"), []);
  const pingPortrait = useMemo(() => assetUrl("companions/color-xiaoyang/yay.webp"), []);
  const activePortrait = pingActive ? pingPortrait : avatarSrc || defaultPortrait;

  const modeCode =
    activeTab === "preset"
      ? `LOOK // ${skin.code}`
      : activeTab === "wallpaper"
        ? formatTelemetryCode("WP", wallpaperOpt.code)
        : activeTab === "finish"
          ? formatTelemetryCode("FN", finishOpt.code)
          : formatTelemetryCode("CH", charmOpt.code);

  return (
    <div
      className={`psg-dyn-stage is-mode-${activeTab}${dark ? " is-dark" : " is-light"}${pingActive ? " is-pinging" : ""}${isHoldingOriginal ? " is-holding" : ""}`}
      data-testid="dressup-dynamic-stage"
      data-stage-mode={activeTab}
      data-skin={skin.id}
      data-finish={customization.frameFinish}
      data-wallpaper={customization.wallpaper}
      data-charm={customization.charm}
      data-theme-tone={dark ? "dark" : "light"}
      style={skinVars}
    >
      <span className="psg-dyn-stripe-bar" aria-hidden="true" />
      <span className="psg-dyn-grid" aria-hidden="true" />
      <span className="psg-dyn-watermark mono" aria-hidden="true">
        {skin.code}
      </span>
      <PhoneWallpaperLayer
        wallpaper={customization.wallpaper}
        className={`psg-dyn-wallpaper-svg${activeTab === "wallpaper" ? " is-hero" : ""}`}
      />

      {/* Top Architectural Telemetry Strip */}
      <div className="psg-dyn-top">
        <span className={`psg-dyn-signal-pill mono${isHoldingOriginal ? " is-orig" : pingActive ? " is-alert" : ""}`}>
          <span className="psg-dyn-signal-dot" aria-hidden="true" />
          <span>{isHoldingOriginal ? "原样对比" : pingActive ? "新来信" : "实时试穿"}</span>
        </span>
        <span className="psg-dyn-code-stamp mono">{modeCode}</span>
      </div>

      {/* Adaptive Framing Body */}
      <div className="psg-dyn-canvas">
        {activeTab === "preset" ? (
          <div className="psg-dyn-look">
            <div className="psg-dyn-companion-row">
              <div className="psg-dyn-portrait-frame">
                <img src={activePortrait} alt={assistantName} className="psg-dyn-portrait-img" />
                <span className="psg-dyn-portrait-dot" aria-hidden="true" />
              </div>
              <div className="psg-dyn-role-plate">
                <div className="psg-dyn-role-top">
                  <span className="psg-dyn-role-name truncate">{assistantName}</span>
                  <span className="psg-dyn-role-code mono">{skin.code}</span>
                </div>
                <span className="psg-dyn-role-sub truncate">
                  {pingActive ? "飞书 · 收到新来信" : `${skin.name} · ${finishOpt.name}`}
                </span>
              </div>
              {customization.charm !== "none" ? (
                <span className="psg-dyn-mini-charm" aria-hidden="true">
                  <PhoneCharmHardware charm={customization.charm} standalone />
                </span>
              ) : null}
            </div>

            <div className="psg-dyn-bubbles">
              <div
                className={`psg-dyn-bubble is-ext${pingActive ? " is-ping-pop" : ""}`}
                data-testid="dressup-stage-incoming-bubble"
              >
                <span className="psg-dyn-bubble-kicker mono">{pingActive ? "飞书 · 林川" : "飞书 · 协作群"}</span>
                <span className="psg-dyn-bubble-copy">
                  {pingActive ? "实机验收全绿，十点准时发版！" : "候选包清单对齐了，帮我过一下？"}
                </span>
              </div>
              <div className="psg-dyn-bubble is-asst">
                <span className="psg-dyn-bubble-copy">已整理 3 条核心结论并回传，全部绿灯。</span>
              </div>
            </div>

            <div className="psg-dyn-telemetry-row mono" aria-hidden="true">
              <span>{wallpaperOpt.code}</span>
              <span>{finishOpt.code}</span>
              <span>{charmOpt.code}</span>
            </div>
          </div>
        ) : null}

        {activeTab === "wallpaper" ? (
          <div className="psg-dyn-wallpaper-view" data-testid="dressup-stage-wallpaper-canvas">
            <span className="psg-dyn-reticle is-tl" aria-hidden="true" />
            <span className="psg-dyn-reticle is-tr" aria-hidden="true" />
            <span className="psg-dyn-reticle is-bl" aria-hidden="true" />
            <span className="psg-dyn-reticle is-br" aria-hidden="true" />
            <div className="psg-dyn-spec-plaque">
              <span className="psg-dyn-spec-code mono">{formatTelemetryCode("WP", wallpaperOpt.code)}</span>
              <strong className="psg-dyn-spec-name">{wallpaperOpt.name}</strong>
              <span className="psg-dyn-spec-caption">{wallpaperOpt.caption}</span>
            </div>
          </div>
        ) : null}

        {activeTab === "finish" ? (
          <div className="psg-dyn-finish-view" data-testid="dressup-stage-finish-macro">
            <div className="psg-macro-chassis" data-finish={customization.frameFinish}>
              <span className="psg-macro-chamfer-glint" aria-hidden="true" />
              <span className="psg-macro-knurl-btn" aria-hidden="true">
                <span className="psg-macro-knurl-lines" />
              </span>
              <span className="psg-macro-bezel-seam" aria-hidden="true" />
              <div className="psg-macro-inner-glass">
                <span className="psg-macro-glass-code mono">{finishOpt.code}</span>
              </div>
            </div>
            <div className="psg-dyn-spec-plaque is-compact">
              <span className="psg-dyn-spec-code mono">{formatTelemetryCode("FN", finishOpt.code)}</span>
              <strong className="psg-dyn-spec-name">{finishOpt.name}</strong>
              <span className="psg-dyn-spec-caption">{finishOpt.caption}</span>
            </div>
          </div>
        ) : null}

        {activeTab === "charm" ? (
          <div className="psg-dyn-charm-view" data-testid="dressup-stage-charm-macro">
            <div className="psg-charm-pedestal">
              <span className="psg-charm-axis-x" aria-hidden="true" />
              <span className="psg-charm-axis-y" aria-hidden="true" />
              <span className="psg-charm-corner-arc" aria-hidden="true" />
              <span className="psg-charm-lug-ring">
                <PhoneCharmHardware charm={customization.charm} standalone />
              </span>
            </div>
            <div className="psg-dyn-spec-plaque is-compact">
              <span className="psg-dyn-spec-code mono">{formatTelemetryCode("CH", charmOpt.code)}</span>
              <strong className="psg-dyn-spec-name">{charmOpt.name}</strong>
              <span className="psg-dyn-spec-caption">{charmOpt.caption}</span>
            </div>
          </div>
        ) : null}
      </div>

      {/* Floating Compact HUD Micro-Key Row */}
      <div className="psg-dyn-hud" role="group" aria-label="试穿控制键">
        <button
          type="button"
          className="psg-hud-key"
          data-testid="dressup-theme-flip"
          onClick={onToggleDark}
        >
          {dark ? <Sun size={11} /> : <Moon size={11} />}
          <span>{dark ? "浅色" : "深色"}</span>
        </button>
        <button
          type="button"
          className={`psg-hud-key${isHoldingOriginal ? " is-alert-pressed" : ""}`}
          data-testid="dressup-hold-original"
          onPointerDown={onBeginHoldOriginal}
          onPointerUp={onEndHoldOriginal}
          onPointerLeave={onEndHoldOriginal}
          onPointerCancel={onEndHoldOriginal}
          onBlur={onEndHoldOriginal}
          onKeyDown={(e) => {
            if (e.key === " " || e.key === "Enter") onBeginHoldOriginal();
          }}
          onKeyUp={(e) => {
            if (e.key === " " || e.key === "Enter") onEndHoldOriginal();
          }}
        >
          <Eye size={11} />
          <span>按住看原样</span>
        </button>
        <button
          type="button"
          className={`psg-hud-key${pingActive ? " is-signal-lit" : ""}`}
          data-testid="dressup-simulate-ping"
          onClick={onSimulatePing}
        >
          <BellRing size={11} />
          <span>模拟来信</span>
        </button>
      </div>
    </div>
  );
});

export interface PhoneSpecimenDeckProps {
  activeTab: StudioTabId;
  effectiveSkin: PhoneSkinDefinition;
  effectiveCustom: ResolvedPhoneSkinCustomization;
  previewDark: boolean;
  compact: boolean;
  onSelectSkin: (skinId: string) => void;
  onSelectWallpaper: (id: PhoneWallpaperId) => void;
  onSelectFinish: (id: PhoneFrameFinishId) => void;
  onSelectCharm: (id: PhoneCharmId) => void;
}

interface DeckItemDescriptor {
  id: string;
  code: string;
  shortNum: string;
  name: string;
  caption: string;
  testId: string;
  shellBg: string;
  bezelColor: string;
  accentA: string;
  accentB: string;
  inkColor: string;
  screenBg: string;
  wallpaperId?: PhoneWallpaperId;
  charmId?: PhoneCharmId;
}

export const PhoneSpecimenDeck = memo(function PhoneSpecimenDeck({
  activeTab,
  effectiveSkin,
  effectiveCustom,
  previewDark,
  compact,
  onSelectSkin,
  onSelectWallpaper,
  onSelectFinish,
  onSelectCharm,
}: PhoneSpecimenDeckProps) {
  const skinPal = previewDark ? effectiveSkin.dark : effectiveSkin.light;

  const items = useMemo<DeckItemDescriptor[]>(() => {
    if (activeTab === "preset") {
      return BUILTIN_PHONE_SKINS.map((s) => {
        const p = previewDark ? s.dark : s.light;
        return {
          id: s.id,
          code: s.code,
          shortNum: s.code.split("-")[1] ?? "01",
          name: s.name,
          caption: s.tagline,
          testId: `dressup-skin-${s.id}`,
          shellBg: p.shell,
          bezelColor: p.bezel,
          accentA: p.bubbleAsst,
          accentB: p.bubbleOwner,
          inkColor: p.ink,
          screenBg: p.screen,
          wallpaperId: s.defaultCustomization.wallpaper,
        };
      });
    }
    if (activeTab === "wallpaper") {
      return PHONE_WALLPAPER_OPTIONS.map((w) => ({
        id: w.id,
        code: w.code,
        shortNum: w.code.split("-")[1] ?? "01",
        name: w.name,
        caption: w.caption,
        testId: `dressup-wallpaper-${w.id}`,
        shellBg: skinPal.screen,
        bezelColor: skinPal.line,
        accentA: skinPal.bubbleAsst,
        accentB: skinPal.online,
        inkColor: skinPal.ink,
        screenBg: skinPal.screen,
        wallpaperId: w.id,
      }));
    }
    if (activeTab === "finish") {
      return PHONE_FRAME_FINISH_OPTIONS.map((f) => ({
        id: f.id,
        code: f.code,
        shortNum: f.code.split("-")[1] ?? "01",
        name: f.name,
        caption: f.caption,
        testId: `dressup-finish-${f.id}`,
        shellBg: previewDark ? f.darkShell : f.lightShell,
        bezelColor: previewDark ? f.darkBezel : f.lightBezel,
        accentA: f.swatch,
        accentB: previewDark ? f.darkBezel : f.lightBezel,
        inkColor: skinPal.ink,
        screenBg: skinPal.surfaceSoft,
      }));
    }
    return PHONE_CHARM_OPTIONS.map((c) => ({
      id: c.id,
      code: c.code,
      shortNum: c.code.split("-")[1] ?? "00",
      name: c.name,
      caption: c.caption,
      testId: `dressup-charm-${c.id}`,
      shellBg: skinPal.surfaceSoft,
      bezelColor: skinPal.bezel,
      accentA: skinPal.online,
      accentB: skinPal.bubbleAsst,
      inkColor: skinPal.online,
      screenBg: skinPal.screen,
      charmId: c.id,
    }));
  }, [activeTab, previewDark, skinPal]);

  const activeId =
    activeTab === "preset"
      ? effectiveSkin.id
      : activeTab === "wallpaper"
        ? effectiveCustom.wallpaper
        : activeTab === "finish"
          ? effectiveCustom.frameFinish
          : effectiveCustom.charm;

  const activeIdx = Math.max(
    0,
    items.findIndex((it) => it.id === activeId),
  );
  const activeItem = items[activeIdx] ?? items[0]!;
  const prevItem = items[(activeIdx - 1 + items.length) % items.length]!;
  const nextItem = items[(activeIdx + 1) % items.length]!;

  const selectById = useCallback(
    (id: string) => {
      if (activeTab === "preset") onSelectSkin(id);
      else if (activeTab === "wallpaper") onSelectWallpaper(id as PhoneWallpaperId);
      else if (activeTab === "finish") onSelectFinish(id as PhoneFrameFinishId);
      else onSelectCharm(id as PhoneCharmId);
    },
    [activeTab, onSelectSkin, onSelectWallpaper, onSelectFinish, onSelectCharm],
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        selectById(prevItem.id);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        selectById(nextItem.id);
      }
    },
    [nextItem.id, prevItem.id, selectById],
  );

  return (
    <div
      className={`psg-specimen-wrap${compact ? " is-compact" : " is-modal"}`}
      onKeyDown={handleKeyDown}
    >
      {/* Featured Physical Specimen Slice Carousel */}
      <div className="psg-specimen-carousel" role="region" aria-label="材质切片轮播（支持左右方向键切换）">
        <button
          type="button"
          className="psg-shoulder-slice is-prev"
          data-testid="dressup-specimen-prev"
          aria-label={`切换到上一项：${prevItem.name}`}
          onClick={() => selectById(prevItem.id)}
          style={{
            background: prevItem.shellBg,
            borderColor: prevItem.bezelColor,
          }}
        >
          <span className="psg-shoulder-tint" aria-hidden="true" />
          <span className="psg-shoulder-arrow" aria-hidden="true">
            <ChevronLeft size={12} strokeWidth={2.6} />
          </span>
          <span className="psg-shoulder-code mono">{prevItem.shortNum}</span>
        </button>

        <div
          className={`psg-specimen-card is-tab-${activeTab}`}
          data-testid="dressup-specimen-active"
          tabIndex={0}
          aria-label={`当前选中：${activeItem.name}（${activeItem.code}），按左右方向键切换`}
        >
          <span
            className="psg-specimen-slash"
            style={{
              background: activeItem.shellBg,
              borderColor: activeItem.bezelColor,
              color: activeItem.inkColor,
            }}
            aria-hidden="true"
          >
            {activeTab === "preset" && activeItem.wallpaperId ? (
              <PhoneWallpaperLayer wallpaper={activeItem.wallpaperId} className="psg-specimen-wp-mini" />
            ) : null}
            {activeTab === "wallpaper" && activeItem.wallpaperId ? (
              <PhoneWallpaperLayer wallpaper={activeItem.wallpaperId} className="psg-specimen-wp-mini is-strong" />
            ) : null}
            {activeTab === "finish" ? <span className="psg-specimen-glint" /> : null}
            {activeTab === "charm" && activeItem.charmId ? (
              <span className="psg-specimen-charm-holder">
                <PhoneCharmHardware charm={activeItem.charmId} standalone />
              </span>
            ) : null}
            {activeTab === "preset" ? (
              <span className="psg-specimen-bubble-duo">
                <span className="psg-specimen-b is-a" style={{ background: activeItem.accentA }} />
                <span className="psg-specimen-b is-b" style={{ background: activeItem.accentB }} />
              </span>
            ) : null}
          </span>

          <div className="psg-specimen-body">
            <div className="psg-specimen-head">
              <span className="psg-specimen-code mono">{activeItem.code}</span>
              <span className="psg-specimen-stamp mono">
                <Check size={10} strokeWidth={3} />
                <span>已选</span>
              </span>
            </div>
            <strong className="psg-specimen-name truncate">{activeItem.name}</strong>
            <span className="psg-specimen-caption truncate">{activeItem.caption}</span>
          </div>
        </div>

        <button
          type="button"
          className="psg-shoulder-slice is-next"
          data-testid="dressup-specimen-next"
          aria-label={`切换到下一项：${nextItem.name}`}
          onClick={() => selectById(nextItem.id)}
          style={{
            background: nextItem.shellBg,
            borderColor: nextItem.bezelColor,
          }}
        >
          <span className="psg-shoulder-tint" aria-hidden="true" />
          <span className="psg-shoulder-arrow" aria-hidden="true">
            <ChevronRight size={12} strokeWidth={2.6} />
          </span>
          <span className="psg-shoulder-code mono">{nextItem.shortNum}</span>
        </button>
      </div>

      {/* Zero-Scroll Direct Swatch Index Strip (All 5 Skins / 5 Wallpapers / 5 Finishes / 6 Charms) */}
      <div
        className={`psg-index-rail is-count-${items.length}`}
        role="group"
        aria-label="快捷选择栏"
      >
        {items.map((item) => {
          const selected = item.id === activeId;
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={selected}
              aria-label={`${item.name} (${item.code})`}
              title={`${item.name} · ${item.code}`}
              data-testid={item.testId}
              className={`psg-index-chip${selected ? " is-selected" : ""}`}
              onClick={() => selectById(item.id)}
            >
              <span
                className={`psg-index-swatch is-tab-${activeTab}`}
                style={{
                  background: item.shellBg,
                  borderColor: item.bezelColor,
                  color: item.inkColor,
                }}
                aria-hidden="true"
              >
                {activeTab === "preset" ? (
                  <>
                    <span className="psg-index-dot" style={{ background: item.accentA }} />
                    <span className="psg-index-dot is-sm" style={{ background: item.accentB }} />
                  </>
                ) : null}
                {activeTab === "wallpaper" && item.wallpaperId ? (
                  <PhoneWallpaperLayer wallpaper={item.wallpaperId} className="psg-index-wp-svg" />
                ) : null}
                {activeTab === "finish" ? <span className="psg-index-glint" /> : null}
                {activeTab === "charm" && item.charmId ? (
                  <PhoneCharmHardware charm={item.charmId} standalone />
                ) : null}
              </span>
              <span className="psg-index-label mono">
                {compact ? item.shortNum : item.name}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
});
