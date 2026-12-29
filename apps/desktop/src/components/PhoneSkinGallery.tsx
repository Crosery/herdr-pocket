/**
 * Phone Skin Gallery inside Extensions Marketplace (「主题」-> 「手机皮肤」).
 *
 * Renders flagship 244px dual-theme tactile showcase stages (108x218 primary phone +
 * 8-degree angled rear opposite-theme phone that swaps on hover/focus) using the
 * shared `PhoneSkinScene`, and opens an interactive 1:1 `PhoneDressUpStudio` inside
 * a `PocketModal` for non-destructive per-assistant try-on & part customization.
 */
import { memo, useCallback, useMemo, useState } from "react";
import { Check, Eye, RotateCcw, Smartphone, Sparkles } from "lucide-react";
import { assistantAvatarStore, resolveSidebarAssistantAvatarSrc } from "../lib/assistantAvatarStore";
import { assistantPhoneStore } from "../lib/assistantPhoneState";
import { defaultBotAvatarIdForRole, getBotAvatarOption } from "../lib/botAvatars";
import { assetUrl } from "../lib/bridge";
import {
  BUILTIN_PHONE_SKINS,
  PHONE_CHARM_OPTIONS,
  PHONE_FRAME_FINISH_OPTIONS,
  PHONE_WALLPAPER_OPTIONS,
  cancelPhoneSkinTryOn,
  clearAssistantPhoneSkinOverride,
  phoneSkinStore,
  setAssistantPhoneSkin,
  setGlobalDefaultPhoneSkin,
  startPhoneSkinTryOn,
  type PhoneSkinDefinition,
} from "../lib/phoneSkinStore";
import { projectBotStore } from "../lib/projectBotClient";
import { settingsStore } from "../lib/store";
import { useAssistantDisplayName } from "./AssistantInlineWorkspace";
import { PhoneDressUpStudio } from "./PhoneDressUpStudio";
import { PhoneSkinScene } from "./PhoneSkinScene";
import { PocketBadge, PocketButton, PocketModal, useToast } from "./PocketUI";
import "../styles/phone-skin-gallery.css";

interface AssistantChoice {
  value: string;
  label: string;
  name: string;
  avatarSrc?: string;
}

export interface PhoneSkinGalleryProps {
  externalQuery?: string;
  externalFilter?: "all" | "installed";
  maxItems?: number;
}

const DualThemeShowcaseStage = memo(function DualThemeShowcaseStage({
  skin,
  primaryDark,
  assistantName,
  avatarSrc,
  onOpenStudio,
}: {
  skin: PhoneSkinDefinition;
  primaryDark: boolean;
  assistantName: string;
  avatarSrc?: string;
  onOpenStudio: () => void;
}) {
  return (
    <button
      type="button"
      className={`psg-card-stage${primaryDark ? " is-primary-dark" : ""}`}
      data-testid={`phone-skin-stage-${skin.id}`}
      aria-label={`打开「${skin.name}」1:1 试穿工作台（悬停可切换浅色与深色展示）`}
      onClick={onOpenStudio}
    >
      <span className="psg-stage-grid-bg" aria-hidden="true" />
      <span className="psg-stage-watermark mono" aria-hidden="true">
        {skin.code}
      </span>
      <span className="psg-stage-corner-code mono" aria-hidden="true">
        {skin.code}
      </span>
      <span className="psg-stage-tone-hint mono" aria-hidden="true">
        {primaryDark ? "DARK // LIGHT" : "LIGHT // DARK"}
      </span>

      <span className="psg-dual-pair" aria-hidden="true">
        <span className="psg-dual-slot is-rear">
          <PhoneSkinScene
            skin={skin}
            dark={!primaryDark}
            assistantName={assistantName}
            avatarSrc={avatarSrc}
            size="card"
          />
        </span>
        <span className="psg-dual-slot is-front">
          <PhoneSkinScene
            skin={skin}
            dark={primaryDark}
            assistantName={assistantName}
            avatarSrc={avatarSrc}
            size="card"
          />
        </span>
      </span>

      <span className="psg-stage-hover-cta" aria-hidden="true">
        <Eye size={12} />
        <span>1:1 试穿工作台</span>
      </span>
    </button>
  );
});

export const PhoneSkinGallery = memo(function PhoneSkinGallery({
  externalQuery = "",
  externalFilter = "all",
  maxItems,
}: PhoneSkinGalleryProps) {
  const toast = useToast();
  const displayName = useAssistantDisplayName();
  const skinState = phoneSkinStore.use((s) => s);
  const phoneAssistants = assistantPhoneStore.use((s) => s.assistants);
  const projectOverview = projectBotStore.use((s) => s.overview);
  const projectBots = useMemo(() => projectOverview?.projects ?? [], [projectOverview]);
  const avatarSnap = assistantAvatarStore.use((s) => s);
  const themeChoice = settingsStore.use((s) => s.theme);
  const isDarkTheme =
    themeChoice === "dark" ||
    (themeChoice === "system" &&
      typeof document !== "undefined" &&
      document.documentElement.dataset.theme === "dark");

  const [targetAssistantId, setTargetAssistantId] = useState("main");
  const [studioOpen, setStudioOpen] = useState(false);

  const mainAvatarSrc = useMemo(() => {
    const resolved = resolveSidebarAssistantAvatarSrc(avatarSnap.avatarId, assetUrl);
    return resolved || assetUrl("companions/color-xiaoyang/default.webp");
  }, [avatarSnap.avatarId]);

  const assistantChoices = useMemo<AssistantChoice[]>(() => {
    if (phoneAssistants.length > 0) {
      return phoneAssistants.map((a) => ({
        value: a.id,
        label: `${a.name}（${a.roleLabel}）`,
        name: a.name,
        avatarSrc: a.avatarSrc || mainAvatarSrc,
      }));
    }
    const list: AssistantChoice[] = [
      {
        value: "main",
        label: `${displayName || "小羊"}（主助理）`,
        name: displayName || "小羊",
        avatarSrc: mainAvatarSrc,
      },
    ];
    for (const entry of projectBots) {
      const bot = entry.bot;
      if (!bot?.projectId) continue;
      const opt = getBotAvatarOption(bot.avatarId || defaultBotAvatarIdForRole(bot.roleKind, bot.templateId));
      const botName = bot.name || bot.projectId;
      list.push({
        value: bot.projectId,
        label: `${botName}（协作助理）`,
        name: botName,
        avatarSrc: assetUrl(opt.asset),
      });
    }
    return list;
  }, [phoneAssistants, projectBots, displayName, mainAvatarSrc]);

  const selectedAssistant = useMemo(
    () => assistantChoices.find((a) => a.value === targetAssistantId) ?? assistantChoices[0]!,
    [assistantChoices, targetAssistantId],
  );

  const skins = useMemo(() => {
    const q = externalQuery.trim().toLowerCase();
    let list = BUILTIN_PHONE_SKINS.filter((s) => {
      if (externalFilter === "installed" && !skinState.installedIds.includes(s.id)) return false;
      if (!q) return true;
      return `${s.name} ${s.tagline} ${s.id} ${s.code} 手机 皮肤 装扮`.toLowerCase().includes(q);
    });
    if (maxItems && list.length > maxItems) list = list.slice(0, maxItems);
    return list;
  }, [externalQuery, externalFilter, maxItems, skinState.installedIds]);

  const activeOverride = skinState.perAssistantSkinId[targetAssistantId] ?? null;
  const hasActiveTryOn = Boolean(skinState.tryOnSkinId || skinState.tryOnDraft);

  const handleOpenStudio = useCallback(
    (skinId: string) => {
      startPhoneSkinTryOn(targetAssistantId, skinId);
      setStudioOpen(true);
    },
    [targetAssistantId],
  );

  const handleModalOpenChange = useCallback((nextOpen: boolean) => {
    setStudioOpen(nextOpen);
    if (!nextOpen) {
      cancelPhoneSkinTryOn();
    }
  }, []);

  const handleStudioDone = useCallback(() => {
    setStudioOpen(false);
  }, []);

  return (
    <div className="psg-gallery-wrap" data-testid="phone-skin-gallery">
      <div className="psg-toolbar">
        <div className="psg-target">
          <Smartphone size={14} />
          <span>为指定助理挑选手机装扮</span>
          {assistantChoices.length <= 1 ? (
            <span className="psg-target-badge" data-testid="phone-skin-target-badge">
              {selectedAssistant.label}
            </span>
          ) : (
            <div className="psg-target-pills" role="radiogroup" aria-label="选择应用手机皮肤的助理">
              {assistantChoices.map((choice) => {
                const active = choice.value === targetAssistantId;
                return (
                  <PocketButton
                    key={choice.value}
                    variant={active ? "primary" : "ghost"}
                    size="sm"
                    role="radio"
                    aria-checked={active}
                    data-testid={`phone-skin-target-${choice.value}`}
                    onClick={() => setTargetAssistantId(choice.value)}
                  >
                    <span>{choice.label}</span>
                  </PocketButton>
                );
              })}
            </div>
          )}
        </div>
        <div className="psg-toolbar-right">
          {activeOverride ? (
            <PocketButton
              variant="ghost"
              size="sm"
              data-testid="phone-skin-reset-follow"
              onClick={() => {
                clearAssistantPhoneSkinOverride(targetAssistantId);
                toast("已恢复跟随全局默认手机装扮");
              }}
            >
              <RotateCcw size={13} />
              <span>恢复跟随默认</span>
            </PocketButton>
          ) : null}
          {hasActiveTryOn ? (
            <PocketButton
              variant="soft"
              size="sm"
              data-testid="phone-skin-exit-tryon"
              onClick={() => {
                cancelPhoneSkinTryOn();
                setStudioOpen(false);
              }}
            >
              <span>退出试穿</span>
            </PocketButton>
          ) : null}
        </div>
      </div>

      <div className="psg-grid">
        {skins.map((skin) => {
          const isGlobal = skinState.globalSkinId === skin.id;
          const isOverride = activeOverride === skin.id;
          const isTrying =
            skinState.tryOnSkinId === skin.id ||
            (skinState.tryOnTargetAssistantId === targetAssistantId && skinState.tryOnDraft?.skinId === skin.id);
          const wpCode =
            PHONE_WALLPAPER_OPTIONS.find((w) => w.id === skin.defaultCustomization.wallpaper)?.code ?? "WP-01";
          const fmCode =
            PHONE_FRAME_FINISH_OPTIONS.find((f) => f.id === skin.defaultCustomization.frameFinish)?.code ?? "FM-01";
          const chCode =
            PHONE_CHARM_OPTIONS.find((c) => c.id === skin.defaultCustomization.charm)?.code ?? "CH-00";
          return (
            <article
              key={skin.id}
              className={`psg-card${isGlobal || isOverride ? " is-active" : ""}${isTrying ? " is-trying" : ""}`}
              data-testid={`phone-skin-card-${skin.id}`}
            >
              <span className="psg-card-trim" aria-hidden="true" />
              <DualThemeShowcaseStage
                skin={skin}
                primaryDark={isDarkTheme}
                assistantName={selectedAssistant.name}
                avatarSrc={selectedAssistant.avatarSrc}
                onOpenStudio={() => handleOpenStudio(skin.id)}
              />

              <div className="psg-meta">
                <div className="psg-title-row">
                  <div className="psg-title-main">
                    <span className="psg-name truncate">{skin.name}</span>
                    <span className="psg-code-pill mono">{skin.code}</span>
                  </div>
                  <div className="psg-badges">
                    {isOverride ? <PocketBadge tone="mint">此助理独享</PocketBadge> : null}
                    {isGlobal ? <PocketBadge tone="sky">全局默认</PocketBadge> : null}
                    {isTrying ? <PocketBadge tone="warn">试穿中</PocketBadge> : null}
                  </div>
                </div>
                <p className="psg-tagline">{skin.tagline}</p>
                <div className="psg-spec-strip mono" aria-hidden="true">
                  <span>{wpCode}</span>
                  <span>{fmCode}</span>
                  <span>{chCode}</span>
                </div>
              </div>

              <div className="psg-actions">
                <PocketButton
                  variant="ghost"
                  size="sm"
                  className="psg-tac-btn is-ghost"
                  data-testid={`phone-skin-tryon-${skin.id}`}
                  onClick={() => handleOpenStudio(skin.id)}
                >
                  <Eye size={13} />
                  <span>1:1 试穿</span>
                </PocketButton>
                <PocketButton
                  variant="soft"
                  size="sm"
                  className="psg-tac-btn is-soft"
                  data-testid={`phone-skin-assign-${skin.id}`}
                  onClick={() => {
                    setAssistantPhoneSkin(targetAssistantId, skin.id);
                    toast(`已为「${selectedAssistant.name}」专属应用「${skin.name}」`);
                  }}
                >
                  <Sparkles size={13} />
                  <span>仅此助理</span>
                </PocketButton>
                <PocketButton
                  variant="primary"
                  size="sm"
                  className="psg-tac-btn is-signal"
                  data-testid={`phone-skin-global-${skin.id}`}
                  onClick={() => {
                    setGlobalDefaultPhoneSkin(skin.id);
                    toast(`已将「${skin.name}」设为全局默认手机装扮`);
                  }}
                >
                  <Check size={13} />
                  <span>设为默认</span>
                </PocketButton>
              </div>
            </article>
          );
        })}
      </div>

      <PocketModal
        open={studioOpen}
        onOpenChange={handleModalOpenChange}
        title="手机装扮 1:1 试穿工作台"
        subtitle={`正在预览「${selectedAssistant.name}」的机身套装、壁纸、边框材质与挂件`}
        icon={<Smartphone size={16} />}
        width={820}
        className="psg-studio-modal"
      >
        <PhoneDressUpStudio
          assistantId={targetAssistantId}
          assistantName={selectedAssistant.name}
          avatarSrc={selectedAssistant.avatarSrc}
          isDark={isDarkTheme}
          compact={false}
          onDone={handleStudioDone}
        />
      </PocketModal>
    </div>
  );
});
