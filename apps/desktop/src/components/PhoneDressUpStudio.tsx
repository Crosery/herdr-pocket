/**
 * Interactive Phone Dress-Up Studio (`PhoneDressUpStudio`).
 *
 * The single entry point lives in the assistant phone. Its compact layout
 * keeps the material preview, four category tabs and apply controls together.
 *
 * Shares the single scoped try-on transaction in `phoneSkinStore` so previewing
 * never mutates saved preferences or leaks across sibling assistants until committed.
 */
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  Eye,
  Grid2x2,
  Layers,
  Palette,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import {
  STANDARD_PHONE_SKIN_ID,
  cancelPhoneSkinTryOn,
  commitPhoneSkinTryOn,
  phoneSkinStore,
  resolveEffectivePhoneCustomization,
  resolveEffectivePhoneSkin,
  setPhoneSkinTryOnHoldOriginal,
  startPhoneSkinTryOn,
  updatePhoneSkinTryOnDraft,
  usesStandardPhoneFinish,
  type PhoneCharmId,
  type PhoneFrameFinishId,
  type PhoneSkinCustomization,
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

  // Do NOT auto-start a try-on draft on mount: opening Appearance displays the real current
  // appearance (including native default) and previews only after an active user selection.
  const isStandardActive = usesStandardPhoneFinish(assistantId, skinState);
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
  const hasActiveDraft = Boolean(skinState.tryOnTargetAssistantId === assistantId && skinState.tryOnDraft);
  const isHoldingOriginal = hasActiveDraft && skinState.tryOnHoldOriginal;

  const ensureScopedTryOn = useCallback((initialSkinId?: string) => {
    const cur = phoneSkinStore.get();
    if (cur.tryOnTargetAssistantId !== assistantId || !cur.tryOnDraft) {
      const savedId = usesStandardPhoneFinish(assistantId, cur)
        ? STANDARD_PHONE_SKIN_ID
        : resolveEffectivePhoneSkin(assistantId, cur).id;
      startPhoneSkinTryOn(assistantId, initialSkinId ?? savedId);
    }
  }, [assistantId]);

  const handleSelectSkin = useCallback(
    (skinId: string) => {
      if (isHoldingOriginal) return;
      ensureScopedTryOn(skinId);
      updatePhoneSkinTryOnDraft({ skinId });
    },
    [ensureScopedTryOn, isHoldingOriginal],
  );

  // A plain finish stores no accessory data. An explicit part selection starts
  // a material draft; opening a category alone must not create or save one.
  const selectPart = useCallback((customization: PhoneSkinCustomization) => {
    if (isHoldingOriginal || (isStandardActive && customization.charm === "none")) return;
    ensureScopedTryOn(effectiveSkin.id);
    updatePhoneSkinTryOnDraft({ skinId: effectiveSkin.id, customization });
  }, [effectiveSkin.id, ensureScopedTryOn, isHoldingOriginal, isStandardActive]);

  const handleSelectWallpaper = useCallback(
    (wallpaper: PhoneWallpaperId) => selectPart({ wallpaper }), [selectPart],
  );
  const handleSelectFinish = useCallback(
    (frameFinish: PhoneFrameFinishId) => selectPart({ frameFinish }), [selectPart],
  );
  const handleSelectCharm = useCallback(
    (charm: PhoneCharmId) => selectPart({ charm }), [selectPart],
  );

  const handleToggleDark = useCallback(() => {
    setPreviewDark((v) => !v);
  }, []);

  const handleSimulatePing = useCallback(() => {
    setSimulateTick((t) => t + 1);
  }, []);

  const holdOriginal = useCallback((hold: boolean) => {
    const current = phoneSkinStore.get();
    if (current.tryOnTargetAssistantId === assistantId && current.tryOnDraft) {
      setPhoneSkinTryOnHoldOriginal(hold);
    }
  }, [assistantId]);

  const beginHoldOriginal = useCallback(() => holdOriginal(true), [holdOriginal]);
  const endHoldOriginal = useCallback(() => holdOriginal(false), [holdOriginal]);

  const handleCancel = useCallback(() => {
    if (phoneSkinStore.get().tryOnTargetAssistantId === assistantId) cancelPhoneSkinTryOn();
    onDone?.();
  }, [assistantId, onDone]);

  const applyAppearance = useCallback((scope: "assistant" | "global") => {
    if (isHoldingOriginal) return;
    // Confirming the current look may deliberately change its scope even
    // when the user did not select a different swatch first.
    ensureScopedTryOn();
    const saved = commitPhoneSkinTryOn(scope);
    onDone?.();
    toast(
      saved
        ? (scope === "assistant" ? `已应用到「${assistantName}」` : "已设为默认外观")
        : "仅本次生效，本地存储已满未能保存，刷新后将恢复原外观",
      !saved,
    );
  }, [assistantName, ensureScopedTryOn, isHoldingOriginal, onDone, toast]);

  const handleResetFollow = useCallback(() => {
    if (isHoldingOriginal) return;
    const target = phoneSkinStore.get().tryOnTargetAssistantId;
    if (target !== null && target !== assistantId) return;
    const saved = commitPhoneSkinTryOn("follow", assistantId);
    onDone?.();
    toast(
      saved
        ? `已恢复「${assistantName}」跟随全局默认外观`
        : "仅本次生效，本地存储已满未能保存，刷新后将恢复原设置",
      !saved,
    );
  }, [assistantId, assistantName, isHoldingOriginal, onDone, toast]);

  const tabIcon = (id: StudioTabId) => {
    switch (id) {
      case "preset":
        return <Palette size={14} />;
      case "wallpaper":
        return <Grid2x2 size={14} />;
      case "finish":
        return <Layers size={14} />;
      case "charm":
        return <Sparkles size={14} />;
    }
  };

  const tabStrip = (
    <div className={`psg-tab-rail${compact ? " is-compact" : ""}`} role="tablist" aria-label="手机装扮分类">
      {STUDIO_TABS.map((tab) => {
        const active = activeTab === tab.id;
        return (
          <PocketButton
            variant="ghost"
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
          </PocketButton>
        );
      })}
    </div>
  );

  const specimenDeck = (
    <PhoneSpecimenDeck
      activeTab={activeTab}
      isStandard={isStandardActive}
      isPreviewing={hasActiveDraft}
      isHoldingOriginal={isHoldingOriginal}
      effectiveSkin={effectiveSkin}
      effectiveCustom={effectiveCustom}
      previewDark={isHoldingOriginal ? isDark : previewDark}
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
          className="psg-apply is-ghost"
          data-testid="dressup-cancel-btn"
          onClick={handleCancel}
        >
          <span>取消</span>
        </PocketButton>
        {hasAssistantOverride ? (
          <PocketButton
            variant="ghost"
            size="sm"
            className="psg-apply is-reset"
            data-testid="dressup-reset-follow-btn"
            disabled={isHoldingOriginal}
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
          className="psg-apply is-soft"
          data-testid="dressup-apply-assistant-btn"
          disabled={isHoldingOriginal}
          onClick={() => applyAppearance("assistant")}
        >
          {!compact ? <Sparkles size={12} /> : null}
          <span>仅此助理</span>
        </PocketButton>
        <PocketButton
          variant="primary"
          size="sm"
          className="psg-apply is-default"
          data-testid="dressup-apply-global-btn"
          disabled={isHoldingOriginal}
          onClick={() => applyAppearance("global")}
        >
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
          isStandard={isStandardActive}
          isPreviewing={hasActiveDraft}
          skin={effectiveSkin}
          customization={effectiveCustom}
          dark={isHoldingOriginal ? isDark : previewDark}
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
              {assistantName}
            </span>
          </div>
          <PocketButton
            variant="ghost"
            disabled={!hasActiveDraft}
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
          </PocketButton>
        </div>

        <PhoneSkinScene
          skin={effectiveSkin}
          customization={effectiveCustom}
          dark={isHoldingOriginal ? isDark : previewDark}
          assistantName={assistantName}
          avatarSrc={avatarSrc}
          size="stage"
          interactive
        />
      </div>

      <div className="psg-studio-right">
        <div className="psg-studio-head">
          <div className="psg-studio-head-top">
            <span className="psg-studio-serial">外观</span>
            {hasAssistantOverride ? (
              <PocketBadge tone="mint">此助理专属</PocketBadge>
            ) : (
              <PocketBadge tone="sky">跟随默认</PocketBadge>
            )}
          </div>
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
