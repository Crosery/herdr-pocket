/**
 * Interactive Phone Dress-Up Studio (`PhoneDressUpStudio`).
 *
 * Mounted in BOTH:
 * 1. In-phone `装扮` tab (`compact={true}` — Borderless Dynamic Framing Material Stage +
 *    Slanted 4-Tab Blade Strip + Physical Specimen Slice Carousel + Single-Row Tactical Action Bar)
 * 2. Marketplace 1:1 Try-On Studio modal (`compact={false}`, wide two-column stage)
 *
 * Shares the single scoped try-on transaction in `phoneSkinStore` so previewing
 * never mutates saved preferences or leaks across sibling assistants until committed.
 */
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  Eye,
  Grid2x2,
  Layers,
  Palette,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import {
  cancelPhoneSkinTryOn,
  commitPhoneSkinTryOn,
  phoneSkinStore,
  resolveEffectivePhoneCustomization,
  resolveEffectivePhoneSkin,
  setPhoneSkinTryOnHoldOriginal,
  startPhoneSkinTryOn,
  updatePhoneSkinTryOnDraft,
  type PhoneCharmId,
  type PhoneFrameFinishId,
  type PhoneWallpaperId,
} from "../lib/phoneSkinStore";
import { PhoneSkinScene } from "./PhoneSkinScene";
import {
  PhoneDynamicMaterialStage,
  PhoneSpecimenDeck,
  type StudioTabId,
} from "./PhoneSkinStageView";
import { PocketBadge, PocketButton, useToast } from "./PocketUI";
import "../styles/phone-skin-gallery.css";

export interface PhoneDressUpStudioProps {
  assistantId: string;
  assistantName: string;
  avatarSrc?: string;
  isDark: boolean;
  compact?: boolean;
  onDone?: () => void;
}

const STUDIO_TABS: readonly { id: StudioTabId; label: string }[] = [
  { id: "preset", label: "套装" },
  { id: "wallpaper", label: "壁纸" },
  { id: "finish", label: "材质" },
  { id: "charm", label: "挂件" },
];

export const PhoneDressUpStudio = memo(function PhoneDressUpStudio({
  assistantId,
  assistantName,
  avatarSrc,
  isDark,
  compact = false,
  onDone,
}: PhoneDressUpStudioProps) {
  const toast = useToast();
  const skinState = phoneSkinStore.use((s) => s);
  const [activeTab, setActiveTab] = useState<StudioTabId>("preset");
  const [previewDark, setPreviewDark] = useState<boolean>(isDark);
  const [simulateTick, setSimulateTick] = useState<number>(0);

  useEffect(() => {
    setPreviewDark(isDark);
  }, [isDark]);

  // Ensure an isolated per-assistant scoped try-on transaction is active for this assistant.
  useEffect(() => {
    const cur = phoneSkinStore.get();
    if (cur.tryOnTargetAssistantId !== assistantId || !cur.tryOnDraft) {
      const effective = resolveEffectivePhoneSkin(assistantId, cur);
      startPhoneSkinTryOn(assistantId, effective.id);
    }
  }, [assistantId]);

  const effectiveSkin = useMemo(
    () => resolveEffectivePhoneSkin(assistantId, skinState),
    [assistantId, skinState],
  );
  const effectiveCustom = useMemo(
    () => resolveEffectivePhoneCustomization(assistantId, skinState),
    [assistantId, skinState],
  );
  const hasAssistantOverride = Boolean(
    assistantId in skinState.perAssistantSkinId || assistantId in skinState.perAssistantCustomization,
  );
  const isHoldingOriginal = skinState.tryOnHoldOriginal;

  const ensureScopedTryOn = useCallback(() => {
    const cur = phoneSkinStore.get();
    if (cur.tryOnTargetAssistantId !== assistantId || !cur.tryOnDraft) {
      startPhoneSkinTryOn(assistantId, resolveEffectivePhoneSkin(assistantId, cur).id);
    }
  }, [assistantId]);

  const handleSelectSkin = useCallback(
    (skinId: string) => {
      ensureScopedTryOn();
      updatePhoneSkinTryOnDraft({ skinId });
    },
    [ensureScopedTryOn],
  );

  const handleSelectWallpaper = useCallback(
    (wallpaper: PhoneWallpaperId) => {
      ensureScopedTryOn();
      updatePhoneSkinTryOnDraft({ customization: { wallpaper } });
    },
    [ensureScopedTryOn],
  );

  const handleSelectFinish = useCallback(
    (frameFinish: PhoneFrameFinishId) => {
      ensureScopedTryOn();
      updatePhoneSkinTryOnDraft({ customization: { frameFinish } });
    },
    [ensureScopedTryOn],
  );

  const handleSelectCharm = useCallback(
    (charm: PhoneCharmId) => {
      ensureScopedTryOn();
      updatePhoneSkinTryOnDraft({ customization: { charm } });
    },
    [ensureScopedTryOn],
  );

  const handleToggleDark = useCallback(() => {
    setPreviewDark((v) => !v);
  }, []);

  const handleSimulatePing = useCallback(() => {
    setSimulateTick((t) => t + 1);
  }, []);

  const beginHoldOriginal = useCallback(() => {
    setPhoneSkinTryOnHoldOriginal(true);
  }, []);

  const endHoldOriginal = useCallback(() => {
    setPhoneSkinTryOnHoldOriginal(false);
  }, []);

  const handleCancel = useCallback(() => {
    cancelPhoneSkinTryOn();
    onDone?.();
  }, [onDone]);

  const handleApplyAssistant = useCallback(() => {
    const skinName = effectiveSkin.name;
    commitPhoneSkinTryOn("assistant");
    toast(`已为「${assistantName}」专属应用「${skinName}」装扮`);
    onDone?.();
  }, [assistantName, effectiveSkin.name, onDone, toast]);

  const handleApplyGlobal = useCallback(() => {
    const skinName = effectiveSkin.name;
    commitPhoneSkinTryOn("global");
    toast(`已将「${skinName}」设为全局默认手机装扮`);
    onDone?.();
  }, [effectiveSkin.name, onDone, toast]);

  const handleResetFollow = useCallback(() => {
    commitPhoneSkinTryOn("follow");
    toast(`已恢复「${assistantName}」跟随全局默认装扮`);
    onDone?.();
  }, [assistantName, onDone, toast]);

  const tabIcon = (id: StudioTabId) => {
    switch (id) {
      case "preset":
        return <Palette size={11} />;
      case "wallpaper":
        return <Grid2x2 size={11} />;
      case "finish":
        return <Layers size={11} />;
      case "charm":
        return <Sparkles size={11} />;
    }
  };

  const tabStrip = (
    <div className={`psg-tab-rail${compact ? " is-compact" : ""}`} role="tablist" aria-label="手机装扮分类">
      {STUDIO_TABS.map((tab) => {
        const active = activeTab === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            data-testid={`dressup-tab-${tab.id}`}
            className={`psg-tab-btn${active ? " is-active" : ""}`}
            onClick={() => setActiveTab(tab.id)}
          >
            <span className="psg-tab-inner">
              {tabIcon(tab.id)}
              <span>{tab.label}</span>
            </span>
          </button>
        );
      })}
    </div>
  );

  const specimenDeck = (
    <PhoneSpecimenDeck
      activeTab={activeTab}
      effectiveSkin={effectiveSkin}
      effectiveCustom={effectiveCustom}
      previewDark={previewDark}
      compact={compact}
      onSelectSkin={handleSelectSkin}
      onSelectWallpaper={handleSelectWallpaper}
      onSelectFinish={handleSelectFinish}
      onSelectCharm={handleSelectCharm}
    />
  );

  const footerBar = (
    <div
      className={`psg-studio-footer${compact ? " is-compact" : ""}${hasAssistantOverride ? " has-reset" : ""}`}
    >
      <div className="psg-studio-footer-left">
        <PocketButton
          variant="ghost"
          size="sm"
          className="psg-tac-btn is-ghost"
          data-testid="dressup-cancel-btn"
          onClick={handleCancel}
        >
          <span>取消</span>
        </PocketButton>
        {hasAssistantOverride ? (
          <PocketButton
            variant="ghost"
            size="sm"
            className="psg-tac-btn is-reset"
            data-testid="dressup-reset-follow-btn"
            onClick={handleResetFollow}
          >
            {!compact ? <RotateCcw size={12} /> : null}
            <span>恢复跟随</span>
          </PocketButton>
        ) : null}
      </div>
      <div className="psg-studio-footer-right">
        <PocketButton
          variant="soft"
          size="sm"
          className="psg-tac-btn is-soft"
          data-testid="dressup-apply-assistant-btn"
          onClick={handleApplyAssistant}
        >
          {!compact ? <Sparkles size={12} /> : null}
          <span>仅此助理</span>
        </PocketButton>
        <PocketButton
          variant="primary"
          size="sm"
          className="psg-tac-btn is-signal"
          data-testid="dressup-apply-global-btn"
          onClick={handleApplyGlobal}
        >
          <Check size={12} strokeWidth={2.6} />
          <span>{compact ? "设为默认" : "设为全局默认"}</span>
        </PocketButton>
      </div>
    </div>
  );

  if (compact) {
    return (
      <section
        className={`psg-studio is-compact${previewDark ? " is-preview-dark" : " is-preview-light"}`}
        data-testid="phone-dressup-studio"
        aria-label={`${assistantName}手机装扮工作台`}
      >
        <PhoneDynamicMaterialStage
          activeTab={activeTab}
          skin={effectiveSkin}
          customization={effectiveCustom}
          dark={previewDark}
          assistantName={assistantName}
          avatarSrc={avatarSrc}
          isHoldingOriginal={isHoldingOriginal}
          simulateSignal={simulateTick}
          onToggleDark={handleToggleDark}
          onBeginHoldOriginal={beginHoldOriginal}
          onEndHoldOriginal={endHoldOriginal}
          onSimulatePing={handleSimulatePing}
        />

        <div className="psg-studio-parts is-compact">
          {tabStrip}
          {specimenDeck}
        </div>

        {footerBar}
      </section>
    );
  }

  return (
    <section
      className={`psg-studio is-modal${previewDark ? " is-preview-dark" : " is-preview-light"}`}
      data-testid="phone-dressup-studio"
      aria-label={`${assistantName} 1:1 手机装扮工作台`}
    >
      <div className="psg-studio-left">
        <div className="psg-studio-beacon-bar">
          <div className="psg-studio-beacon-left">
            <span className={`psg-beacon-dot${isHoldingOriginal ? " is-orig" : ""}`} aria-hidden="true" />
            <span className="psg-beacon-label">
              {isHoldingOriginal ? "原样对比中" : `正在为「${assistantName}」1:1 试穿`}
            </span>
          </div>
          <button
            type="button"
            className={`psg-hold-btn${isHoldingOriginal ? " is-pressed" : ""}`}
            data-testid="dressup-hold-original"
            onPointerDown={beginHoldOriginal}
            onPointerUp={endHoldOriginal}
            onPointerLeave={endHoldOriginal}
            onPointerCancel={endHoldOriginal}
            onBlur={endHoldOriginal}
            onKeyDown={(e) => {
              if (e.key === " " || e.key === "Enter") beginHoldOriginal();
            }}
            onKeyUp={(e) => {
              if (e.key === " " || e.key === "Enter") endHoldOriginal();
            }}
          >
            <Eye size={13} />
            <span>按住看原样</span>
          </button>
        </div>

        <PhoneSkinScene
          skin={effectiveSkin}
          customization={effectiveCustom}
          dark={previewDark}
          assistantName={assistantName}
          avatarSrc={avatarSrc}
          size="stage"
          interactive
        />
      </div>

      <div className="psg-studio-right">
        <div className="psg-studio-head">
          <div className="psg-studio-head-top">
            <span className="psg-studio-serial mono">{effectiveSkin.code} // STUDIO</span>
            {hasAssistantOverride ? (
              <PocketBadge tone="mint">此助理专属</PocketBadge>
            ) : (
              <PocketBadge tone="sky">跟随全局</PocketBadge>
            )}
          </div>
          <h3 className="psg-studio-title">{effectiveSkin.name}</h3>
          <p className="psg-studio-sub">{effectiveSkin.tagline}</p>
        </div>

        <div className="psg-studio-parts">
          {tabStrip}
          {specimenDeck}
        </div>

        {footerBar}
      </div>
    </section>
  );
});
