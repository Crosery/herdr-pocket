import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  FolderOpen,
  Music,
  Play,
  ShieldAlert,
  Volume2,
  VolumeX,
} from "lucide-react";
import { PocketBadge, PocketButton, PocketIconButton, useToast } from "./PocketUI";
import {
  BUILTIN_CHIMES,
  customSoundFileName,
  isSupportedAudioPath,
  previewAlertSound,
  resolveSoundIdForCategory,
  setWebCustomSoundFile,
  soundDisplayLabel,
  soundDurationMs,
  soundWaveformBars,
  type AlertSoundCategory,
} from "../lib/alertSound";
import { isTauri } from "../lib/bridge";
import { native, type SoundCatalog } from "../lib/native";
import { settingsStore, updateSettings } from "../lib/store";

type SoundFilterTab = "all" | "featured" | "system" | "custom";

interface SoundCardModel {
  id: string;
  label: string;
  code: string;
  badge?: string;
  badgeTone?: "pink" | "lav" | "mint" | "sky" | "neutral";
  category: "featured" | "system" | "custom";
  bars: readonly number[];
  muted?: boolean;
}

const VOLUME_STEPS: ReadonlyArray<{ label: string; value: number }> = [
  { label: "25%", value: 0.25 },
  { label: "50%", value: 0.5 },
  { label: "75%", value: 0.75 },
  { label: "100%", value: 1.0 },
];

const SCENES: ReadonlyArray<{
  id: AlertSoundCategory;
  title: string;
  shortDesc: string;
  settingKey: "alertSoundBlocked" | "alertSoundDone" | "alertSoundError";
}> = [
  { id: "blocked", title: "审批 / 提问", shortDesc: "等待授权或输入", settingKey: "alertSoundBlocked" },
  { id: "done", title: "任务完成", shortDesc: "后台任务结束", settingKey: "alertSoundDone" },
  { id: "error", title: "异常报错", shortDesc: "运行中断告警", settingKey: "alertSoundError" },
];

const PLATFORM_BADGE: Record<string, { label: string; tone: "sky" | "lav" | "mint" }> = {
  macos: { label: "macOS", tone: "lav" },
  windows: { label: "Win", tone: "sky" },
  linux: { label: "Linux", tone: "mint" },
};

function nearestVolumeStep(vol: number): number {
  let best = 0.75;
  let minDiff = Number.POSITIVE_INFINITY;
  for (const step of VOLUME_STEPS) {
    const diff = Math.abs(vol - step.value);
    if (diff < minDiff) {
      minDiff = diff;
      best = step.value;
    }
  }
  return best;
}

function SceneIcon({ id }: { id: AlertSoundCategory }) {
  if (id === "blocked") return <ShieldAlert size={14} />;
  if (id === "done") return <CheckCircle2 size={14} />;
  return <AlertTriangle size={14} />;
}

export function NotificationSoundGallery({
  catalog,
  disabled,
  platformName,
}: {
  catalog: SoundCatalog | null;
  disabled?: boolean;
  platformName: string;
}) {
  const toast = useToast();
  const alertSoundBlocked = settingsStore.use((s) => s.alertSoundBlocked);
  const alertSoundDone = settingsStore.use((s) => s.alertSoundDone);
  const alertSoundError = settingsStore.use((s) => s.alertSoundError);
  const alertSoundVolume = settingsStore.use((s) => s.alertSoundVolume);
  const alertSoundCustomPath = settingsStore.use((s) => s.alertSoundCustomPath);

  const [activeScene, setActiveScene] = useState<AlertSoundCategory>("blocked");
  const [filterTab, setFilterTab] = useState<SoundFilterTab>("all");
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [webFileLabel, setWebFileLabel] = useState<string | null>(() => customSoundFileName(alertSoundCustomPath));
  const playTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setWebFileLabel(customSoundFileName(alertSoundCustomPath));
  }, [alertSoundCustomPath]);

  useEffect(() => {
    return () => {
      if (playTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(playTimerRef.current);
      }
    };
  }, []);

  const soundSettings = useMemo(
    () => ({ alertSoundBlocked, alertSoundDone, alertSoundError }),
    [alertSoundBlocked, alertSoundDone, alertSoundError],
  );

  const resolvedByScene = useMemo(
    () => ({
      blocked: resolveSoundIdForCategory("blocked", catalog, soundSettings),
      done: resolveSoundIdForCategory("done", catalog, soundSettings),
      error: resolveSoundIdForCategory("error", catalog, soundSettings),
    }),
    [catalog, soundSettings],
  );

  const activeSelectedId = resolvedByScene[activeScene];
  const activeVolume = nearestVolumeStep(alertSoundVolume);
  const hasSystemSounds = Boolean(catalog && catalog.systemSounds.length > 0);

  const triggerPlayVisual = useCallback((soundId: string, scene: AlertSoundCategory, volOverride?: number) => {
    if (soundId === "none") return;
    if (playTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(playTimerRef.current);
    }
    setPlayingId(soundId);
    const dur = Math.max(460, soundDurationMs(soundId) + 180);
    if (typeof window !== "undefined") {
      playTimerRef.current = window.setTimeout(() => {
        playTimerRef.current = null;
        setPlayingId((cur) => (cur === soundId ? null : cur));
      }, dur);
    }
    void previewAlertSound(soundId, scene, volOverride);
  }, []);

  const selectSoundForActiveScene = useCallback(
    (soundId: string, playNow = true) => {
      const meta = SCENES.find((s) => s.id === activeScene)!;
      updateSettings({ [meta.settingKey]: soundId });
      if (playNow && soundId !== "none") {
        triggerPlayVisual(soundId, activeScene);
      }
    },
    [activeScene, triggerPlayVisual],
  );

  const handlePickCustomFile = useCallback(async () => {
    if (isTauri()) {
      try {
        const picked = await native.pickFile();
        if (!picked) return;
        if (!isSupportedAudioPath(picked)) {
          toast("请选择 mp3、wav、ogg、m4a、aac、flac 或 aiff 格式的音频文件", true);
          return;
        }
        updateSettings({ alertSoundCustomPath: picked });
        setWebFileLabel(customSoundFileName(picked));
        selectSoundForActiveScene("custom", true);
        toast(`已加载自定义提示音：${customSoundFileName(picked)}`);
      } catch (e) {
        toast((e as Error).message || "选择音频文件失败", true);
      }
      return;
    }
    fileInputRef.current?.click();
  }, [selectSoundForActiveScene, toast]);

  const cards = useMemo<SoundCardModel[]>(() => {
    const out: SoundCardModel[] = [];

    for (const chime of BUILTIN_CHIMES) {
      out.push({
        id: chime.id,
        label: chime.label,
        code: chime.code,
        badge: "精选",
        badgeTone: "pink",
        category: "featured",
        bars: chime.bars,
      });
    }

    out.push({
      id: "system:default",
      label: "跟随系统默认",
      code: "System",
      badge: "系统",
      badgeTone: "neutral",
      category: "system",
      bars: soundWaveformBars("system:default"),
    });

    if (catalog && catalog.systemSounds.length > 0) {
      const platMeta = PLATFORM_BADGE[catalog.platform] ?? { label: "系统", tone: "neutral" as const };
      for (const s of catalog.systemSounds) {
        const [mainTitle, subTitle] = s.label.includes(" · ") ? s.label.split(" · ", 2) : [s.label, s.name];
        out.push({
          id: s.id,
          label: subTitle && mainTitle !== subTitle ? subTitle : mainTitle || s.name,
          code: s.name,
          badge: platMeta.label,
          badgeTone: platMeta.tone,
          category: "system",
          bars: soundWaveformBars(s.id),
        });
      }
    }

    out.push({
      id: "none",
      label: "静音",
      code: "Silent",
      badge: "无声",
      badgeTone: "neutral",
      category: "custom",
      bars: soundWaveformBars("none"),
      muted: true,
    });

    return out;
  }, [catalog]);

  const visibleCards = useMemo(() => {
    if (filterTab === "all") return cards;
    return cards.filter((c) => c.category === filterTab);
  }, [cards, filterTab]);

  const showCustomCard = filterTab === "all" || filterTab === "custom";
  const customSelected = activeSelectedId === "custom";
  const customPlaying = playingId === "custom";

  return (
    <div className={`sf-sound-studio${disabled ? " is-disabled" : ""}`} data-testid="notification-sound-studio">
      {/* Hidden native file input (allowed by ui-component-rules.md:16 for Web/H5 audio upload) */}
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*,.mp3,.wav,.ogg,.m4a,.aac,.flac,.aiff"
        style={{ display: "none" }}
        onChange={(e) => {
          const file = e.target.files?.[0] ?? null;
          e.target.value = "";
          if (!file) return;
          const { name } = setWebCustomSoundFile(file);
          setWebFileLabel(name);
          selectSoundForActiveScene("custom", true);
          toast(`已载入提示音：${name ?? file.name}`);
        }}
      />

      {/* 1. Scenario cards: switch which event you are customizing & audition each in 1 click */}
      <div className="sf-sound-scenes" role="tablist" aria-label="按提醒场景配置提示音">
        {SCENES.map((scene) => {
          const curId = resolvedByScene[scene.id];
          const curLabel = soundDisplayLabel(curId, catalog, alertSoundCustomPath);
          const isActive = activeScene === scene.id;
          const isPlayingThis = playingId === curId && curId !== "none";
          return (
            <div key={scene.id} className={`sf-scene-tab${isActive ? " is-active" : ""}`}>
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                disabled={disabled}
                className="sf-scene-tab-main"
                onClick={() => setActiveScene(scene.id)}
              >
                <div className="sf-scene-tab-head">
                  <span className={`sf-scene-icon is-${scene.id}`} aria-hidden="true">
                    <SceneIcon id={scene.id} />
                  </span>
                  <span className="sf-scene-title truncate">{scene.title}</span>
                </div>
                <div className="sf-scene-current truncate">{curLabel}</div>
              </button>
              <PocketIconButton
                size="sm"
                className={`sf-scene-play${isPlayingThis ? " is-playing" : ""}`}
                tooltip={`试听「${scene.title}」提示音`}
                aria-label={`试听${scene.title}`}
                disabled={disabled || curId === "none"}
                onClick={() => triggerPlayVisual(curId, scene.id)}
              >
                {curId === "none" ? <VolumeX size={13} /> : <Volume2 size={13} />}
              </PocketIconButton>
            </div>
          );
        })}
      </div>

      {/* 2. Unified filter & volume toolbar */}
      <div className="sf-sound-toolbar">
        <div className="segmented" role="tablist" aria-label="筛选提示音来源">
          <button
            type="button"
            role="tab"
            aria-selected={filterTab === "all"}
            disabled={disabled}
            className={filterTab === "all" ? "active" : ""}
            onClick={() => setFilterTab("all")}
          >
            全部
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filterTab === "featured"}
            disabled={disabled}
            className={filterTab === "featured" ? "active" : ""}
            onClick={() => setFilterTab("featured")}
          >
            精选 9 音
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filterTab === "system"}
            disabled={disabled}
            className={filterTab === "system" ? "active" : ""}
            onClick={() => setFilterTab("system")}
          >
            {hasSystemSounds ? `${platformName} 系统音` : "系统默认"}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filterTab === "custom"}
            disabled={disabled}
            className={filterTab === "custom" ? "active" : ""}
            onClick={() => setFilterTab("custom")}
          >
            静音与自定义
          </button>
        </div>

        <div className="sf-volume-strip">
          <Volume2 size={14} className="sf-volume-icon" aria-hidden="true" />
          <div className="segmented" role="group" aria-label="提示音量">
            {VOLUME_STEPS.map((step) => (
              <button
                key={step.label}
                type="button"
                disabled={disabled}
                className={activeVolume === step.value ? "active" : ""}
                onClick={() => {
                  updateSettings({ alertSoundVolume: step.value });
                  if (activeSelectedId !== "none") {
                    triggerPlayVisual(activeSelectedId, activeScene, step.value);
                  }
                }}
              >
                {step.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 3. Visualized sound tile gallery with acoustic waveform bars & 1-click audition */}
      <div className="sf-sound-grid" role="listbox" aria-label="选择提示音">
        {visibleCards.map((card) => {
          const selected = activeSelectedId === card.id;
          const playing = playingId === card.id;
          return (
            <article
              key={card.id}
              className={`sf-sound-card${selected ? " is-selected" : ""}${playing ? " is-playing" : ""}${card.muted ? " is-muted" : ""}`}
            >
              <button
                type="button"
                role="option"
                aria-selected={selected}
                disabled={disabled}
                className="sf-sound-card-main"
                onClick={() => selectSoundForActiveScene(card.id, true)}
              >
                <div className="sf-sound-wave" aria-hidden="true">
                  {card.muted ? (
                    <span className="sf-sound-mute-glyph">
                      <VolumeX size={15} />
                    </span>
                  ) : (
                    card.bars.map((h, idx) => (
                      <span
                        key={idx}
                        className="sf-sound-bar"
                        style={{
                          height: `${h}%`,
                          animationDelay: `${idx * 45}ms`,
                        }}
                      />
                    ))
                  )}
                </div>

                <div className="sf-sound-meta">
                  <div className="sf-sound-title-row">
                    <span className="sf-sound-name truncate">{card.label}</span>
                    {selected ? (
                      <span className="sf-sound-check" aria-hidden="true">
                        <Check size={12} strokeWidth={3} />
                      </span>
                    ) : null}
                  </div>
                  <div className="sf-sound-sub-row">
                    <span className="sf-sound-code mono truncate">{card.code}</span>
                    {card.badge ? (
                      <PocketBadge tone={card.badgeTone ?? "neutral"} className="sf-sound-badge">
                        {card.badge}
                      </PocketBadge>
                    ) : null}
                  </div>
                </div>
              </button>

              {!card.muted ? (
                <PocketIconButton
                  size="sm"
                  className={`sf-sound-play-btn${playing ? " active" : ""}`}
                  tooltip={`试听 ${card.label}`}
                  aria-label={`试听 ${card.label}`}
                  disabled={disabled}
                  onClick={() => triggerPlayVisual(card.id, activeScene)}
                >
                  {playing ? <Volume2 size={13} /> : <Play size={12} />}
                </PocketIconButton>
              ) : null}
            </article>
          );
        })}

        {showCustomCard ? (
          <article
            className={`sf-sound-card sf-sound-card-custom${customSelected ? " is-selected" : ""}${customPlaying ? " is-playing" : ""}`}
          >
            <button
              type="button"
              role="option"
              aria-selected={customSelected}
              disabled={disabled}
              className="sf-sound-card-main"
              onClick={() => {
                if (webFileLabel) {
                  selectSoundForActiveScene("custom", true);
                } else {
                  void handlePickCustomFile();
                }
              }}
            >
              <div className="sf-sound-wave" aria-hidden="true">
                {webFileLabel ? (
                  soundWaveformBars("custom").map((h, idx) => (
                    <span
                      key={idx}
                      className="sf-sound-bar"
                      style={{
                        height: `${h}%`,
                        animationDelay: `${idx * 45}ms`,
                      }}
                    />
                  ))
                ) : (
                  <span className="sf-sound-mute-glyph">
                    <Music size={15} />
                  </span>
                )}
              </div>

              <div className="sf-sound-meta">
                <div className="sf-sound-title-row">
                  <span className="sf-sound-name truncate">自定义音频</span>
                  {customSelected ? (
                    <span className="sf-sound-check" aria-hidden="true">
                      <Check size={12} strokeWidth={3} />
                    </span>
                  ) : null}
                </div>
                <div className="sf-sound-sub-row">
                  <span className="sf-sound-code mono truncate">
                    {webFileLabel || "mp3 / wav / ogg / m4a"}
                  </span>
                  <PocketBadge tone="sky" className="sf-sound-badge">
                    自定义
                  </PocketBadge>
                </div>
              </div>
            </button>

            <div className="sf-sound-custom-actions">
              {webFileLabel ? (
                <PocketIconButton
                  size="sm"
                  className={`sf-sound-play-btn${customPlaying ? " active" : ""}`}
                  tooltip="试听自定义音频"
                  aria-label="试听自定义音频"
                  disabled={disabled}
                  onClick={() => triggerPlayVisual("custom", activeScene)}
                >
                  {customPlaying ? <Volume2 size={13} /> : <Play size={12} />}
                </PocketIconButton>
              ) : null}
              <PocketButton
                size="sm"
                variant="ghost"
                className="sf-sound-pick-btn"
                disabled={disabled}
                onClick={() => void handlePickCustomFile()}
              >
                <FolderOpen size={12} />
                <span>{webFileLabel ? "更换" : "导入"}</span>
              </PocketButton>
            </div>
          </article>
        ) : null}
      </div>
    </div>
  );
}
