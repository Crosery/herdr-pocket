import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Download,
  Eye,
  EyeOff,
  FolderInput,
  Grid3x3,
  Layers,
  MousePointer2,
  RotateCcw,
  Sliders,
  Sparkles,
  Upload,
  Volume2,
  Wind,
  X,
} from "lucide-react";
import {
  LIVE_AVATAR_OFFSET_DEFAULT,
  LIVE_AVATAR_OFFSET_MAX,
  LIVE_AVATAR_OFFSET_MIN,
  LIVE_AVATAR_PHYSICS_DEFAULT,
  LIVE_AVATAR_PHYSICS_MAX,
  LIVE_AVATAR_PHYSICS_MIN,
  LIVE_AVATAR_SCALE_DEFAULT,
  LIVE_AVATAR_SCALE_MAX,
  LIVE_AVATAR_SCALE_MIN,
  createDefaultLiveAvatarRig,
  parseLiveAvatarRigConfig,
  type LiveAvatarAccessoryId,
  type LiveAvatarBuiltinPresetId,
  type LiveAvatarCustomLayoutV1,
  type LiveAvatarExpressionId,
  type LiveAvatarRigConfigV1,
} from "@herdr-pocket/protocol";
import { assetUrl } from "../lib/bridge";
import {
  assistantAvatarStore,
  setLiveAvatarRig,
  type CompanionMood,
} from "../lib/assistantAvatarStore";
import {
  DEFAULT_CUSTOM_SPLIT_LAYOUT,
  readFileAsImageDataUrl,
  splitUploadedImageDataUrl,
} from "../lib/liveAvatar/localSplitter";
import {
  LIVE_AVATAR_PRESET_LIST,
  resolveLiveAvatarPresetManifest,
} from "../lib/liveAvatar/presets";
import {
  LIVE_AVATAR_ACCESSORY_OPTIONS,
  LIVE_AVATAR_EXPRESSION_OPTIONS,
  LIVE_AVATAR_HAIR_SWATCHES,
  LIVE_AVATAR_IRIS_SWATCHES,
  LIVE_AVATAR_STAGE_MOOD_OPTIONS,
  type LiveAvatarCustomUploadLayers,
  type LiveAvatarManualOverrides,
} from "../lib/liveAvatar/types";
import type { LiveAvatarRenderStats } from "../lib/liveAvatar/webglRenderer";
import { LiveAvatarCanvas } from "./LiveAvatarCanvas";
import { LiveAvatarSlider } from "./LiveAvatarSlider";
import { PocketBadge, PocketButton, PocketIconButton, PocketModal, modalStackStore, useToast } from "./PocketUI";

type StudioTab = "appearance" | "motion" | "layers";

function cloneRig(rig: LiveAvatarRigConfigV1): LiveAvatarRigConfigV1 {
  return {
    ...rig,
    appearance: {
      ...rig.appearance,
      accessories: [...rig.appearance.accessories],
    },
    motion: { ...rig.motion },
    ...(rig.customLayout
      ? {
          customLayout: {
            face: [...rig.customLayout.face] as [number, number, number, number],
            eyeL: [...rig.customLayout.eyeL] as [number, number, number, number],
            eyeR: [...rig.customLayout.eyeR] as [number, number, number, number],
            mouth: [...rig.customLayout.mouth] as [number, number, number, number],
          },
        }
      : {}),
  };
}

function captureCompactPureWhiteSnapshot(canvas: HTMLCanvasElement | null): string | null {
  if (!canvas || typeof document === "undefined") return null;
  try {
    const out = document.createElement("canvas");
    const size = 128;
    out.width = size;
    out.height = size;
    const ctx = out.getContext("2d", { alpha: false });
    if (!ctx) return null;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(canvas, 0, 0, size, size);
    const webp = out.toDataURL("image/webp", 0.88);
    if (webp.startsWith("data:image/webp")) return webp;
    return out.toDataURL("image/png");
  } catch {
    return null;
  }
}

export function LiveAvatarDiyModal({
  open,
  onOpenChange,
  onReturnToPicker,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onReturnToPicker?: () => void;
}) {
  const toast = useToast();
  const savedRig = assistantAvatarStore.use((s) => s.liveAvatarRig);
  const savedCustomSrc = assistantAvatarStore.use((s) => s.liveAvatarCustomSourceDataUrl);

  const [draft, setDraft] = useState<LiveAvatarRigConfigV1>(() =>
    savedRig ? cloneRig(savedRig) : createDefaultLiveAvatarRig("cloud-lamb"),
  );
  const [tab, setTab] = useState<StudioTab>("appearance");
  const [stageMood, setStageMood] = useState<CompanionMood>("idle");
  const [speaking, setSpeaking] = useState(false);
  const [showWireframe, setShowWireframe] = useState(false);
  const [overrides, setOverrides] = useState<LiveAvatarManualOverrides>({});
  const [hiddenLayerIds, setHiddenLayerIds] = useState<Set<string>>(() => new Set());
  const [soloLayerId, setSoloLayerId] = useState<string | null>(null);
  const [customLayers, setCustomLayers] = useState<LiveAvatarCustomUploadLayers | null>(null);
  const [customSourceUrl, setCustomSourceUrl] = useState<string | null>(savedCustomSrc);
  const [liveThumbUrl, setLiveThumbUrl] = useState<string | null>(null);
  const [stats, setStats] = useState<LiveAvatarRenderStats & { fps: number }>({
    backend: "webgl2",
    totalTriangles: 0,
    loadedLayers: 0,
    totalLayers: 0,
    fps: 60,
  });

  const stageCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const uploadImgInputRef = useRef<HTMLInputElement | null>(null);
  const importJsonInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setDraft(savedRig ? cloneRig(savedRig) : createDefaultLiveAvatarRig("cloud-lamb"));
    setCustomSourceUrl(savedCustomSrc);
    setOverrides({});
    setHiddenLayerIds(new Set());
    setSoloLayerId(null);
    setShowWireframe(false);
    setStageMood("idle");
    setSpeaking(false);
  }, [open, savedCustomSrc, savedRig]);

  useEffect(() => {
    if (!open || draft.presetId !== "custom-upload" || !customSourceUrl) {
      if (draft.presetId !== "custom-upload") setCustomLayers(null);
      return;
    }
    let alive = true;
    void splitUploadedImageDataUrl(customSourceUrl, draft.customLayout)
      .then((res) => {
        if (!alive) return;
        setCustomLayers(res);
        setDraft((prev) =>
          prev.customLayout ? prev : { ...prev, customLayout: res.layout },
        );
      })
      .catch(() => {
        if (alive) setCustomLayers(null);
      });
    return () => {
      alive = false;
    };
  }, [customSourceUrl, draft.customLayout, draft.presetId, open]);

  const activeManifest = useMemo(
    () => resolveLiveAvatarPresetManifest(draft.presetId),
    [draft.presetId],
  );
  const visibleLayerList = useMemo(() => {
    if (draft.presetId === "custom-upload" && customLayers) {
      return customLayers.layers;
    }
    return activeManifest.layers.filter(
      (l) => l.role !== "accessory" || (l.accessoryId && draft.appearance.accessories.includes(l.accessoryId)),
    );
  }, [activeManifest.layers, customLayers, draft.appearance.accessories, draft.presetId]);

  const handleSelectPreset = useCallback((presetId: LiveAvatarBuiltinPresetId) => {
    setDraft((prev) => ({
      ...prev,
      id: `live-rig:${presetId}`,
      presetId,
      customLayout: undefined,
      updatedAt: Date.now(),
    }));
    setHiddenLayerIds(new Set());
    setSoloLayerId(null);
  }, []);

  const handleToggleAccessory = useCallback((accId: LiveAvatarAccessoryId) => {
    setDraft((prev) => {
      const has = prev.appearance.accessories.includes(accId);
      const next = has
        ? prev.appearance.accessories.filter((a) => a !== accId)
        : [...prev.appearance.accessories, accId];
      return {
        ...prev,
        appearance: { ...prev.appearance, accessories: next },
        updatedAt: Date.now(),
      };
    });
  }, []);

  const handleUploadSingleImage = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      try {
        const dataUrl = await readFileAsImageDataUrl(file);
        const built = await splitUploadedImageDataUrl(dataUrl);
        setCustomSourceUrl(dataUrl);
        setCustomLayers(built);
        setDraft((prev) => ({
          ...prev,
          id: `live-rig:custom-${Date.now().toString(36)}`,
          presetId: "custom-upload",
          customLayout: built.layout,
          updatedAt: Date.now(),
        }));
        setTab("layers");
        toast("已在本地完成单图自动拆件，可在「拆件微调」调整五官位置");
      } catch (err) {
        toast((err as Error).message || "本地单图拆件失败", true);
      }
    },
    [toast],
  );

  const handleImportRigJson = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      try {
        const rawText = await file.text();
        const parsed = parseLiveAvatarRigConfig(JSON.parse(rawText));
        if (!parsed.ok) {
          toast(`导入失败：${parsed.error}`, true);
          return;
        }
        setDraft(parsed.value);
        toast("已导入动态形象参数包");
      } catch {
        toast("导入失败：请提供有效的动态形象 JSON 文件", true);
      }
    },
    [toast],
  );

  const handleExportPng = useCallback(() => {
    const canvas = stageCanvasRef.current;
    if (!canvas) return;
    try {
      const url = canvas.toDataURL("image/png");
      const a = document.createElement("a");
      a.href = url;
      a.download = `${draft.presetId}-white-avatar.png`;
      a.click();
      toast("已导出纯白底 PNG 形象图");
    } catch {
      toast("导出 PNG 失败", true);
    }
  }, [draft.presetId, toast]);

  const handleExportJson = useCallback(() => {
    try {
      const blob = new Blob([JSON.stringify(draft, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${draft.id.replace(/:/g, "-")}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast("已导出动态形象 JSON 参数");
    } catch {
      toast("导出 JSON 失败", true);
    }
  }, [draft, toast]);

  const handleResetDefaults = useCallback(() => {
    const basePreset: LiveAvatarBuiltinPresetId =
      draft.presetId === "custom-upload" ? "cloud-lamb" : draft.presetId;
    setDraft(createDefaultLiveAvatarRig(basePreset));
    setOverrides({});
    setHiddenLayerIds(new Set());
    setSoloLayerId(null);
    setStageMood("idle");
    setSpeaking(false);
    toast("已恢复当前底盘默认参数");
  }, [draft.presetId, toast]);

  const handleSaveAndApply = useCallback(() => {
    const snapshot = captureCompactPureWhiteSnapshot(stageCanvasRef.current);
    const finalRig: LiveAvatarRigConfigV1 = {
      ...draft,
      updatedAt: Date.now(),
    };
    setLiveAvatarRig(finalRig, {
      activate: true,
      snapshotDataUrl: snapshot,
      customSourceDataUrl: draft.presetId === "custom-upload" ? customSourceUrl : null,
    });
    toast("已保存并应用纯白底动态形象");
    onOpenChange(false);
  }, [customSourceUrl, draft, onOpenChange, toast]);

  const updateCustomBox = useCallback(
    (key: keyof LiveAvatarCustomLayoutV1, axis: 0 | 1 | 2 | 3, value: number) => {
      setDraft((prev) => {
        const cur = prev.customLayout ?? DEFAULT_CUSTOM_SPLIT_LAYOUT;
        const box = [...cur[key]] as [number, number, number, number];
        box[axis] = value;
        if (box[0] + box[2] > 0.99) box[2] = Math.max(0.05, Number((0.99 - box[0]).toFixed(3)));
        if (box[1] + box[3] > 0.99) box[3] = Math.max(0.05, Number((0.99 - box[1]).toFixed(3)));
        return {
          ...prev,
          customLayout: { ...cur, [key]: box },
          updatedAt: Date.now(),
        };
      });
    },
    [],
  );

  const previewImgUrl = useMemo(() => {
    if (draft.presetId === "custom-upload" && customSourceUrl) return customSourceUrl;
    return assetUrl(activeManifest.previewAsset);
  }, [activeManifest.previewAsset, customSourceUrl, draft.presetId]);

  // Keep the 22px / 58px / 88px clarity previews synchronized with live shader tints, accessories, overrides & mood
  useEffect(() => {
    if (!open || stats.loadedLayers === 0) return;
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        const snap = captureCompactPureWhiteSnapshot(stageCanvasRef.current);
        if (snap) setLiveThumbUrl(snap);
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [
    customLayers,
    draft,
    hiddenLayerIds,
    open,
    overrides,
    soloLayerId,
    speaking,
    stageMood,
    stats.loadedLayers,
  ]);

  const clarityPreviewSrc = liveThumbUrl ?? previewImgUrl;

  const hasOverrides = Object.keys(overrides).length > 0;
  const hasParentModal = modalStackStore.use((s) => s.stack.length > 1);
  const backButtonLabel = onReturnToPicker ? "返回头像选择" : hasParentModal ? "返回" : "返回头像选择";

  return (
    <PocketModal
      open={open}
      onOpenChange={onOpenChange}
      title="动态形象工坊"
      subtitle="纯白底 2.5D 实时动态形象创作与微调"
      width={860}
      hideHeader
      className="la-studio-modal"
      overlayClassName="la-studio-overlay"
    >
      <div className="la-studio-root" data-testid="live-avatar-diy-modal">
        {/* Top bar with explicit bidirectional return path */}
        <header className="la-studio-topbar">
          <div className="la-studio-topbar-left">
            <PocketButton
              size="sm"
              variant="ghost"
              data-testid="live-avatar-back-btn"
              onClick={() => {
                onOpenChange(false);
                onReturnToPicker?.();
              }}
            >
              <ArrowLeft size={14} />
              <span>{backButtonLabel}</span>
            </PocketButton>
            <div className="la-studio-title-wrap">
              <strong className="la-studio-title">动态形象工坊</strong>
              <PocketBadge tone="pink">实验性</PocketBadge>
            </div>
          </div>

          <div className="la-studio-topbar-right">
            <div className="la-quick-toggles" role="group" aria-label="快捷动态开关">
              <button
                type="button"
                className={`la-quick-chip${draft.motion.pointerFollow ? " is-on" : ""}`}
                aria-pressed={draft.motion.pointerFollow}
                data-testid="live-avatar-toggle-gaze"
                onClick={() =>
                  setDraft((p) => ({
                    ...p,
                    motion: { ...p.motion, pointerFollow: !p.motion.pointerFollow },
                  }))
                }
              >
                <MousePointer2 size={12} />
                <span>跟随光标</span>
              </button>
              <button
                type="button"
                className={`la-quick-chip${draft.motion.autoBlink ? " is-on" : ""}`}
                aria-pressed={draft.motion.autoBlink}
                data-testid="live-avatar-toggle-blink"
                onClick={() =>
                  setDraft((p) => ({
                    ...p,
                    motion: { ...p.motion, autoBlink: !p.motion.autoBlink },
                  }))
                }
              >
                <Eye size={12} />
                <span>自动眨眼</span>
              </button>
              <button
                type="button"
                className={`la-quick-chip${draft.motion.autoBreath ? " is-on" : ""}`}
                aria-pressed={draft.motion.autoBreath}
                data-testid="live-avatar-toggle-breath"
                onClick={() =>
                  setDraft((p) => ({
                    ...p,
                    motion: { ...p.motion, autoBreath: !p.motion.autoBreath },
                  }))
                }
              >
                <Sparkles size={12} />
                <span>自然呼吸</span>
              </button>
              <button
                type="button"
                className={`la-quick-chip${draft.motion.physicsStrength > 0 ? " is-on" : ""}`}
                aria-pressed={draft.motion.physicsStrength > 0}
                data-testid="live-avatar-toggle-physics"
                onClick={() =>
                  setDraft((p) => ({
                    ...p,
                    motion: {
                      ...p.motion,
                      physicsStrength:
                        p.motion.physicsStrength > 0 ? 0 : LIVE_AVATAR_PHYSICS_DEFAULT,
                    },
                  }))
                }
              >
                <Wind size={12} />
                <span>发丝物理</span>
              </button>
              <button
                type="button"
                className={`la-quick-chip${showWireframe ? " is-on" : ""}`}
                aria-pressed={showWireframe}
                data-testid="live-avatar-toggle-wireframe"
                onClick={() => setShowWireframe((v) => !v)}
              >
                <Grid3x3 size={12} />
                <span>网格预览</span>
              </button>
            </div>

            <PocketIconButton
              size="sm"
              aria-label="关闭动态形象工坊"
              data-testid="live-avatar-close-btn"
              onClick={() => onOpenChange(false)}
            >
              <X size={16} />
            </PocketIconButton>
          </div>
        </header>

        {/* Main 2-column studio body */}
        <div className="la-studio-body">
          {/* Left column: Pure #FFFFFF live interactive stage */}
          <section className="la-studio-stage-col" aria-label="实时纯白底动态预览舞台">
            <div className="la-stage-frame" data-testid="live-avatar-stage-frame">
              <LiveAvatarCanvas
                rig={draft}
                size={260}
                mood={stageMood}
                speaking={speaking}
                interactive
                overrides={overrides}
                customLayers={customLayers}
                customSourceDataUrl={customSourceUrl}
                hiddenLayerIds={hiddenLayerIds}
                soloLayerId={soloLayerId}
                showWireframe={showWireframe}
                shape="rounded"
                canvasRef={stageCanvasRef}
                onStats={setStats}
                testId="live-avatar-studio-canvas"
              />
            </div>

            <div className="la-stage-telemetry mono" data-testid="live-avatar-telemetry">
              <span>{stats.fps || 60} FPS</span>
              <span>·</span>
              <span>{stats.backend === "webgl2" ? "WebGL2" : "Canvas2D"}</span>
              <span>·</span>
              <span>{stats.totalTriangles} 三角面</span>
              <span>·</span>
              <span>#FFFFFF 纯白底</span>
            </div>

            {/* Live mood & speaking preview bar */}
            <div className="la-stage-block">
              <div className="la-section-label">状态联调预览（点击舞台轻跳）</div>
              <div className="la-mood-strip" role="group" aria-label="助理状态联调">
                {LIVE_AVATAR_STAGE_MOOD_OPTIONS.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`la-mood-pill${stageMood === m.id ? " is-active" : ""}`}
                    data-testid={`live-avatar-mood-${m.id}`}
                    aria-pressed={stageMood === m.id}
                    onClick={() => setStageMood(m.id)}
                  >
                    {m.label}
                  </button>
                ))}
                <button
                  type="button"
                  className={`la-mood-pill${speaking ? " is-active" : ""}`}
                  data-testid="live-avatar-mood-speaking"
                  aria-pressed={speaking}
                  onClick={() => setSpeaking((v) => !v)}
                >
                  <Volume2 size={11} />
                  <span>说话</span>
                </button>
              </div>
            </div>

            {/* Multi-size pure white clarity preview */}
            <div className="la-stage-block">
              <div className="la-section-label">多尺寸纯白底清晰度预览</div>
              <div className="la-multi-size-row" data-testid="live-avatar-multisize-preview">
                <div className="la-size-item">
                  <span className="la-size-circle" style={{ width: 24, height: 24, backgroundColor: "#FFFFFF" }}>
                    <img src={clarityPreviewSrc} alt="侧栏 22px 预览" width={22} height={22} />
                  </span>
                  <span className="la-size-cap">22px 侧栏</span>
                </div>
                <div className="la-size-item">
                  <span className="la-size-circle" style={{ width: 58, height: 58, backgroundColor: "#FFFFFF" }}>
                    <img src={clarityPreviewSrc} alt="舞台 58px 预览" width={58} height={58} />
                  </span>
                  <span className="la-size-cap">58px 舞台</span>
                </div>
                <div className="la-size-item">
                  <span className="la-size-circle" style={{ width: 72, height: 72, backgroundColor: "#FFFFFF" }}>
                    <img src={clarityPreviewSrc} alt="名片 88px 预览" width={72} height={72} />
                  </span>
                  <span className="la-size-cap">88px 名片</span>
                </div>
              </div>
            </div>

            {/* Local single-image upload & JSON/PNG I/O */}
            <input
              ref={uploadImgInputRef}
              type="file"
              accept="image/png,image/webp,image/jpeg"
              style={{ display: "none" }}
              onChange={(e) => void handleUploadSingleImage(e)}
            />
            <input
              ref={importJsonInputRef}
              type="file"
              accept="application/json,.json"
              style={{ display: "none" }}
              onChange={(e) => void handleImportRigJson(e)}
            />
            <div className="la-io-row">
              <PocketButton
                size="sm"
                variant="soft"
                data-testid="live-avatar-upload-single-btn"
                onClick={() => uploadImgInputRef.current?.click()}
              >
                <Upload size={13} />
                <span>上传单图</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="soft"
                data-testid="live-avatar-import-json-btn"
                onClick={() => importJsonInputRef.current?.click()}
              >
                <FolderInput size={13} />
                <span>导入参数</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="ghost"
                data-testid="live-avatar-export-png-btn"
                onClick={handleExportPng}
              >
                <Download size={13} />
                <span>导出 PNG</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="ghost"
                data-testid="live-avatar-export-json-btn"
                onClick={handleExportJson}
              >
                <Download size={13} />
                <span>导出 JSON</span>
              </PocketButton>
            </div>
          </section>

          {/* Right column: 3 concise studio sub-tabs */}
          <section className="la-studio-ctrl-col" aria-label="形象与动态参数调节">
            <div className="la-studio-tabs" role="tablist" aria-label="工坊分页">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "appearance"}
                className={`la-studio-tab${tab === "appearance" ? " is-active" : ""}`}
                data-testid="live-avatar-tab-appearance"
                onClick={() => setTab("appearance")}
              >
                <Sparkles size={13} />
                <span>形象</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "motion"}
                className={`la-studio-tab${tab === "motion" ? " is-active" : ""}`}
                data-testid="live-avatar-tab-motion"
                onClick={() => setTab("motion")}
              >
                <Sliders size={13} />
                <span>动作与物理</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "layers"}
                className={`la-studio-tab${tab === "layers" ? " is-active" : ""}`}
                data-testid="live-avatar-tab-layers"
                onClick={() => setTab("layers")}
              >
                <Layers size={13} />
                <span>拆件微调</span>
              </button>
            </div>

            <div className="la-studio-scroll">
              {tab === "appearance" ? (
                <div className="la-tab-stack">
                  {/* 3 built-in pure-white multi-layer presets */}
                  <div className="la-ctrl-group">
                    <div className="la-section-label">纯白底精选动态底盘</div>
                    <div className="la-preset-grid" role="radiogroup" aria-label="选择动态底盘">
                      {LIVE_AVATAR_PRESET_LIST.map((preset) => {
                        const active = draft.presetId === preset.id;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={`la-preset-card${active ? " is-active" : ""}`}
                            data-testid={`live-avatar-preset-${preset.id}`}
                            onClick={() => handleSelectPreset(preset.id)}
                          >
                            <span className="la-preset-thumb" style={{ backgroundColor: "#FFFFFF" }}>
                              <img
                                src={assetUrl(preset.previewAsset)}
                                alt={preset.name}
                                width={64}
                                height={64}
                              />
                            </span>
                            <span className="la-preset-name">{preset.name}</span>
                            <span className="la-preset-sub truncate">{preset.tagline}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Hair tint 12-swatch palette */}
                  <div className="la-ctrl-group">
                    <div className="la-section-label">
                      发色实时染色（保留暗部线条与高光）
                    </div>
                    <div className="la-swatch-grid" role="radiogroup" aria-label="选择发色">
                      {LIVE_AVATAR_HAIR_SWATCHES.map((sw) => {
                        const active = (draft.appearance.hairTintHex ?? null) === sw.hex;
                        return (
                          <button
                            key={sw.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            aria-label={`发色 ${sw.label}`}
                            title={sw.label}
                            data-testid={`live-avatar-hair-${sw.id}`}
                            className={`la-swatch-btn${active ? " is-active" : ""}`}
                            onClick={() =>
                              setDraft((p) => ({
                                ...p,
                                appearance: { ...p.appearance, hairTintHex: sw.hex },
                                updatedAt: Date.now(),
                              }))
                            }
                          >
                            <span className="la-swatch-dot" style={{ background: sw.preview }} />
                            <span className="la-swatch-name">{sw.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Iris tint 10-swatch palette */}
                  <div className="la-ctrl-group">
                    <div className="la-section-label">瞳色实时染色</div>
                    <div className="la-swatch-grid" role="radiogroup" aria-label="选择瞳色">
                      {LIVE_AVATAR_IRIS_SWATCHES.map((sw) => {
                        const active = (draft.appearance.irisTintHex ?? null) === sw.hex;
                        return (
                          <button
                            key={sw.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            aria-label={`瞳色 ${sw.label}`}
                            title={sw.label}
                            data-testid={`live-avatar-iris-${sw.id}`}
                            className={`la-swatch-btn${active ? " is-active" : ""}`}
                            onClick={() =>
                              setDraft((p) => ({
                                ...p,
                                appearance: { ...p.appearance, irisTintHex: sw.hex },
                                updatedAt: Date.now(),
                              }))
                            }
                          >
                            <span className="la-swatch-dot" style={{ background: sw.preview }} />
                            <span className="la-swatch-name">{sw.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Accessories */}
                  <div className="la-ctrl-group">
                    <div className="la-section-label">头部配饰叠戴</div>
                    <div className="la-chip-row" role="group" aria-label="头部配饰">
                      {LIVE_AVATAR_ACCESSORY_OPTIONS.map((acc) => {
                        const active = draft.appearance.accessories.includes(acc.id);
                        return (
                          <button
                            key={acc.id}
                            type="button"
                            aria-pressed={active}
                            data-testid={`live-avatar-acc-${acc.id}`}
                            className={`la-option-chip${active ? " is-active" : ""}`}
                            onClick={() => handleToggleAccessory(acc.id)}
                          >
                            {acc.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Default expression */}
                  <div className="la-ctrl-group">
                    <div className="la-section-label">默认神态</div>
                    <div className="la-chip-row" role="radiogroup" aria-label="默认神态">
                      {LIVE_AVATAR_EXPRESSION_OPTIONS.map((expr) => {
                        const active = draft.appearance.defaultExpression === expr.id;
                        return (
                          <button
                            key={expr.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            data-testid={`live-avatar-expr-${expr.id}`}
                            className={`la-option-chip${active ? " is-active" : ""}`}
                            onClick={() => {
                              setStageMood("idle");
                              setDraft((p) => ({
                                ...p,
                                appearance: {
                                  ...p.appearance,
                                  defaultExpression: expr.id as LiveAvatarExpressionId,
                                },
                                updatedAt: Date.now(),
                              }));
                            }}
                          >
                            {expr.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              ) : null}

              {tab === "motion" ? (
                <div className="la-tab-stack">
                  <div className="la-ctrl-group">
                    <div className="between">
                      <div className="la-section-label">实时姿态与表情试调（双击滑块复原）</div>
                      {hasOverrides ? (
                        <PocketButton
                          size="sm"
                          variant="ghost"
                          onClick={() => setOverrides({})}
                        >
                          <RotateCcw size={12} />
                          <span>释放手动锁定</span>
                        </PocketButton>
                      ) : null}
                    </div>
                    <LiveAvatarSlider
                      label="头部左右偏航 (X)"
                      value={overrides.angleX ?? 0}
                      min={-1}
                      max={1}
                      step={0.02}
                      defaultValue={0}
                      onChange={(v) => setOverrides((p) => ({ ...p, angleX: v }))}
                      testId="live-avatar-slider-angle-x"
                    />
                    <LiveAvatarSlider
                      label="头部上下俯仰 (Y)"
                      value={overrides.angleY ?? 0}
                      min={-1}
                      max={1}
                      step={0.02}
                      defaultValue={0}
                      onChange={(v) => setOverrides((p) => ({ ...p, angleY: v }))}
                      testId="live-avatar-slider-angle-y"
                    />
                    <LiveAvatarSlider
                      label="头部微倾角度 (Z)"
                      value={overrides.angleZ ?? 0}
                      min={-1}
                      max={1}
                      step={0.02}
                      defaultValue={0}
                      onChange={(v) => setOverrides((p) => ({ ...p, angleZ: v }))}
                      testId="live-avatar-slider-angle-z"
                    />
                    <LiveAvatarSlider
                      label="眼球视线左右"
                      value={overrides.gazeX ?? 0}
                      min={-1}
                      max={1}
                      step={0.02}
                      defaultValue={0}
                      onChange={(v) => setOverrides((p) => ({ ...p, gazeX: v }))}
                      testId="live-avatar-slider-gaze-x"
                    />
                    <LiveAvatarSlider
                      label="眼球视线上下"
                      value={overrides.gazeY ?? 0}
                      min={-1}
                      max={1}
                      step={0.02}
                      defaultValue={0}
                      onChange={(v) => setOverrides((p) => ({ ...p, gazeY: v }))}
                      testId="live-avatar-slider-gaze-y"
                    />
                    <LiveAvatarSlider
                      label="嘴部开合测试"
                      value={overrides.mouthOpen ?? 0}
                      min={0}
                      max={1}
                      step={0.02}
                      defaultValue={0}
                      formatValue={(v) => `${Math.round(v * 100)}%`}
                      onChange={(v) => setOverrides((p) => ({ ...p, mouthOpen: v }))}
                      testId="live-avatar-slider-mouth"
                    />
                  </div>

                  <div className="la-ctrl-group">
                    <div className="la-section-label">二阶弹簧物理与画幅构图</div>
                    <LiveAvatarSlider
                      label="发丝与耳角弹性强度"
                      value={draft.motion.physicsStrength}
                      min={LIVE_AVATAR_PHYSICS_MIN}
                      max={LIVE_AVATAR_PHYSICS_MAX}
                      step={0.05}
                      defaultValue={LIVE_AVATAR_PHYSICS_DEFAULT}
                      formatValue={(v) => `${Math.round(v * 100)}%`}
                      onChange={(v) =>
                        setDraft((p) => ({
                          ...p,
                          motion: { ...p.motion, physicsStrength: v },
                          updatedAt: Date.now(),
                        }))
                      }
                      testId="live-avatar-slider-physics"
                    />
                    <LiveAvatarSlider
                      label="画幅缩放"
                      value={draft.appearance.scale ?? LIVE_AVATAR_SCALE_DEFAULT}
                      min={LIVE_AVATAR_SCALE_MIN}
                      max={LIVE_AVATAR_SCALE_MAX}
                      step={0.02}
                      defaultValue={LIVE_AVATAR_SCALE_DEFAULT}
                      formatValue={(v) => `${Math.round(v * 100)}%`}
                      onChange={(v) =>
                        setDraft((p) => ({
                          ...p,
                          appearance: { ...p.appearance, scale: v },
                          updatedAt: Date.now(),
                        }))
                      }
                      testId="live-avatar-slider-scale"
                    />
                    <LiveAvatarSlider
                      label="水平位置偏移"
                      value={draft.appearance.offsetX ?? LIVE_AVATAR_OFFSET_DEFAULT}
                      min={LIVE_AVATAR_OFFSET_MIN}
                      max={LIVE_AVATAR_OFFSET_MAX}
                      step={0.01}
                      defaultValue={LIVE_AVATAR_OFFSET_DEFAULT}
                      formatValue={(v) => `${Math.round(v * 100)}%`}
                      onChange={(v) =>
                        setDraft((p) => ({
                          ...p,
                          appearance: { ...p.appearance, offsetX: v },
                          updatedAt: Date.now(),
                        }))
                      }
                      testId="live-avatar-slider-offset-x"
                    />
                    <LiveAvatarSlider
                      label="垂直位置偏移"
                      value={draft.appearance.offsetY ?? LIVE_AVATAR_OFFSET_DEFAULT}
                      min={LIVE_AVATAR_OFFSET_MIN}
                      max={LIVE_AVATAR_OFFSET_MAX}
                      step={0.01}
                      defaultValue={LIVE_AVATAR_OFFSET_DEFAULT}
                      formatValue={(v) => `${Math.round(v * 100)}%`}
                      onChange={(v) =>
                        setDraft((p) => ({
                          ...p,
                          appearance: { ...p.appearance, offsetY: v },
                          updatedAt: Date.now(),
                        }))
                      }
                      testId="live-avatar-slider-offset-y"
                    />
                  </div>
                </div>
              ) : null}

              {tab === "layers" ? (
                <div className="la-tab-stack">
                  {draft.presetId === "custom-upload" ? (
                    <div className="la-ctrl-group">
                      <div className="la-section-label">单图本地自动拆件 · 五官区域微调</div>
                      {(
                        [
                          ["face", "脸部轮廓"],
                          ["eyeL", "左眼区域"],
                          ["eyeR", "右眼区域"],
                          ["mouth", "嘴部区域"],
                        ] as const
                      ).map(([boxKey, label]) => {
                        const rect = (draft.customLayout ?? DEFAULT_CUSTOM_SPLIT_LAYOUT)[boxKey];
                        return (
                          <div key={boxKey} className="la-box-tuner">
                            <div className="la-box-tuner-head">{label}</div>
                            <div className="la-box-tuner-grid">
                              <LiveAvatarSlider
                                label="X 位置"
                                value={rect[0]}
                                min={0.05}
                                max={0.85}
                                step={0.01}
                                defaultValue={DEFAULT_CUSTOM_SPLIT_LAYOUT[boxKey][0]}
                                onChange={(v) => updateCustomBox(boxKey, 0, v)}
                              />
                              <LiveAvatarSlider
                                label="Y 位置"
                                value={rect[1]}
                                min={0.05}
                                max={0.85}
                                step={0.01}
                                defaultValue={DEFAULT_CUSTOM_SPLIT_LAYOUT[boxKey][1]}
                                onChange={(v) => updateCustomBox(boxKey, 1, v)}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}

                  <div className="la-ctrl-group">
                    <div className="between">
                      <div className="la-section-label">
                        部件图层列表（共 {visibleLayerList.length} 层）
                      </div>
                      {soloLayerId || hiddenLayerIds.size > 0 ? (
                        <PocketButton
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            setSoloLayerId(null);
                            setHiddenLayerIds(new Set());
                          }}
                        >
                          全部显示
                        </PocketButton>
                      ) : null}
                    </div>
                    <div className="la-layer-list">
                      {visibleLayerList.map((layer) => {
                        const hidden = hiddenLayerIds.has(layer.id);
                        const solo = soloLayerId === layer.id;
                        return (
                          <div
                            key={layer.id}
                            className={`la-layer-row${hidden ? " is-hidden" : ""}${solo ? " is-solo" : ""}`}
                          >
                            <div className="la-layer-info">
                              <span className="la-layer-name">{layer.label}</span>
                              <span className="la-layer-meta mono">
                                z:{layer.z} · depth:{layer.depth.toFixed(2)}
                              </span>
                            </div>
                            <div className="la-layer-actions">
                              <button
                                type="button"
                                className={`la-layer-btn${solo ? " is-on" : ""}`}
                                aria-pressed={solo}
                                onClick={() => setSoloLayerId((cur) => (cur === layer.id ? null : layer.id))}
                              >
                                独显
                              </button>
                              <button
                                type="button"
                                className="la-layer-btn"
                                aria-label={hidden ? `显示 ${layer.label}` : `隐藏 ${layer.label}`}
                                onClick={() =>
                                  setHiddenLayerIds((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(layer.id)) next.delete(layer.id);
                                    else next.add(layer.id);
                                    return next;
                                  })
                                }
                              >
                                {hidden ? <EyeOff size={13} /> : <Eye size={13} />}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          </section>
        </div>

        {/* Bottom action bar */}
        <footer className="la-studio-footer">
          <PocketButton
            size="sm"
            variant="ghost"
            data-testid="live-avatar-reset-btn"
            onClick={handleResetDefaults}
          >
            <RotateCcw size={13} />
            <span>恢复默认</span>
          </PocketButton>
          <div className="row" style={{ gap: 8 }}>
            <PocketButton
              size="sm"
              variant="soft"
              data-testid="live-avatar-cancel-btn"
              onClick={() => onOpenChange(false)}
            >
              取消
            </PocketButton>
            <PocketButton
              size="sm"
              variant="primary"
              data-testid="live-avatar-save-btn"
              onClick={handleSaveAndApply}
            >
              <Sparkles size={13} />
              <span>保存并应用动态形象</span>
            </PocketButton>
          </div>
        </footer>
      </div>
    </PocketModal>
  );
}
