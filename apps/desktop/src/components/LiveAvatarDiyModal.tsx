import { useEffect, useReducer, useRef, useState, type ChangeEvent } from "react";
import { Activity, ArrowLeft, Download, Drama, Eye, FolderInput, Palette, Redo2, RotateCcw, Scan, Smile, Sparkles, Undo2, Upload, X } from "lucide-react";
import { parseLiveAvatarRigConfig, type LiveAvatarRigConfigV1 as Rig } from "@herdr-pocket/protocol";
import { assetUrl } from "../lib/bridge";
import { assistantAvatarStore, setLiveAvatarRig, type CompanionMood } from "../lib/assistantAvatarStore";
import { isSafeRasterImageDataUrl, MAX_STORED_AVATAR_CHARS, readFileAsImageDataUrl, splitUploadedImageDataUrl } from "../lib/liveAvatar/localSplitter";
import { MIANMIAN_PORTRAIT, studioLayers } from "../lib/liveAvatar/faceArt";
import { isMianmian } from "../lib/liveAvatar/faceShaping";
import { resolveLiveAvatarPresetManifest } from "../lib/liveAvatar/presets";
import { editStudio, newStudio, resetCharacter } from "../lib/liveAvatar/studio";
import { getSharedLiveAvatarEngine } from "../lib/liveAvatar/sharedEngine";
import {
  LIVE_AVATAR_EXPRESSION_OPTIONS, LIVE_AVATAR_STAGE_MOOD_OPTIONS,
  type LiveAvatarCustomUploadLayers, type LiveAvatarManualOverrides,
} from "../lib/liveAvatar/types";
import type { LiveAvatarRenderStats } from "../lib/liveAvatar/webglRenderer";
import { LiveAvatarCanvas } from "./LiveAvatarCanvas";
import {
  CharacterPicker, CropEditor, FaceEditor, FramingEditor, LayerInspector, MotionEditor, PaletteEditor,
} from "./LiveAvatarFeatures";
import { PocketButton, PocketIconButton, PocketModal, PocketSwitch, useToast } from "./PocketUI";

type Props = {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onReturnToPicker?: () => void;
};

const tabs = [
  ["appearance", "造型", Sparkles], ["eyes", "眼睛", Eye], ["lips", "脸部", Smile], ["palette", "配色", Palette],
  ["expression", "表情", Drama], ["motion", "动作", Activity], ["layers", "构图", Scan], ["files", "文件", FolderInput],
] as const;
type Tab = (typeof tabs)[number][0];

// Same compact white avatar format as the assistant picker and static cards.
const PORTRAIT_SIZE = 128;
function captureCompactPureWhiteSnapshot(canvas: HTMLCanvasElement | null): string | null {
  if (!canvas) return null;
  try {
    const out = document.createElement("canvas");
    out.width = out.height = PORTRAIT_SIZE;
    const ctx = out.getContext("2d", { alpha: false });
    if (!ctx) return null;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(canvas, 0, 0, out.width, out.height);
    const webp = out.toDataURL("image/webp", 0.88);
    return webp.startsWith("data:image/webp") ? webp : out.toDataURL("image/png");
  } catch {
    return null;
  }
}

function download(url: string, name: string) {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
}

export function LiveAvatarDiyModal(props: Props) {
  // Each opening starts from current persisted preferences. Closing discards
  // unfinished edits and late image decodes, never the active avatar.
  return props.open ? <AvatarStudio {...props} /> : null;
}

function AvatarStudio({ open, onOpenChange, onReturnToPicker }: Props) {
  const toast = useToast();
  const [history, dispatch] = useReducer(editStudio, undefined, () => {
    const saved = assistantAvatarStore.get();
    return newStudio(saved.liveAvatarRig, saved.liveAvatarCustomSourceDataUrl);
  });
  const { rig, source } = history.current;
  const upload = rig.presetId === "custom-upload";
  const manifest = resolveLiveAvatarPresetManifest(rig.presetId);
  const name = upload ? "我的图片" : isMianmian(rig) ? "绵绵" : manifest.name;
  const [tab, setTab] = useState<Tab>("appearance");
  const [mood, setMood] = useState<CompanionMood>("idle");
  const [speaking, setSpeaking] = useState(false);
  const [wireframe, setWireframe] = useState(false);
  const [overrides, setOverrides] = useState<LiveAvatarManualOverrides>({});
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [solo, setSolo] = useState<string | null>(null);
  const [custom, setCustom] = useState<LiveAvatarCustomUploadLayers | null>(null);
  const [stats, setStats] = useState<(LiveAvatarRenderStats & { fps: number }) | null>(null);
  const [thumb, setThumb] = useState<{ rig: Rig; url: string } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const stageCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const uploadInput = useRef<HTMLInputElement | null>(null);
  const importInput = useRef<HTMLInputElement | null>(null);
  const gesture = useRef<symbol | undefined>(undefined);
  const readId = useRef(0);
  useEffect(() => () => { readId.current++; }, []);

  function edit(next: Rig, picture = source) {
    readId.current++;
    setBusy(false);
    setError("");
    dispatch({ type: "edit", next: { rig: next, source: picture }, drag: gesture.current });
  }

  function clearPreview() {
    setMood("idle");
    setSpeaking(false);
    setWireframe(false);
    setOverrides({});
    setHidden(new Set());
    setSolo(null);
  }

  function navigate(next: Tab) {
    if (tab !== next) clearPreview();
    setTab(next);
  }

  function travel(type: "undo" | "redo") {
    readId.current++;
    setBusy(false);
    setError("");
    clearPreview();
    dispatch({ type });
  }

  useEffect(() => {
    if (!upload || !source) { setCustom(null); return; }
    let active = true;
    void splitUploadedImageDataUrl(source, rig.customLayout).then(layers => {
      if (active) setCustom(layers);
    }).catch(() => {
      if (active) setError("原图读取失败，请重新选图或撤销。");
    });
    return () => { active = false; };
  }, [source, upload, rig.customLayout]);

  // Capture only after the compositor has consumed the new slot data.
  useEffect(() => {
    if (!stats?.loadedLayers) return;
    const frame = requestAnimationFrame(() => {
      const portrait = getSharedLiveAvatarEngine().portrait(stageCanvasRef.current, rig, PORTRAIT_SIZE);
      const url = captureCompactPureWhiteSnapshot(portrait);
      if (url) setThumb({ rig, url });
    });
    return () => cancelAnimationFrame(frame);
  }, [custom, rig, stats?.loadedLayers, stats?.totalLayers]);

  async function importFile(event: ChangeEvent<HTMLInputElement>, image: boolean) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const ticket = ++readId.current;
    setBusy(true);
    setError("");
    try {
      if (image) {
        const data = await readFileAsImageDataUrl(file);
        const split = await splitUploadedImageDataUrl(data);
        if (ticket !== readId.current) return;
        setCustom(split);
        edit({ ...rig, id: `live-rig:custom-${Date.now().toString(36)}`, presetId: "custom-upload", customLayout: split.layout }, split.sourceDataUrl);
        navigate("eyes");
      } else {
        const parsed = parseLiveAvatarRigConfig(JSON.parse(await file.text()));
        if (ticket !== readId.current) return;
        if (!parsed.ok) throw new Error("参数格式不正确，请使用工坊导出的 JSON。");
        if (parsed.value.presetId === "custom-upload" && !source) throw new Error("这份参数需要原图。请先上传对应图片。");
        edit(parsed.value);
        navigate("appearance");
      }
    } catch (err) {
      if (ticket === readId.current) setError(err instanceof Error && !(err instanceof SyntaxError) ? err.message : "参数文件无法读取，请检查后重试。");
    } finally {
      if (ticket === readId.current) setBusy(false);
    }
  }

  function exportFile(png: boolean) {
    try {
      const canvas = stageCanvasRef.current;
      if (png) {
        if (!canvas) return;
        download(canvas.toDataURL("image/png"), rig.presetId + "-white-avatar.png");
      } else {
        const url = URL.createObjectURL(new Blob([JSON.stringify(rig, null, 2)], { type: "application/json" }));
        download(url, rig.id.replace(/:/g, "-") + ".json");
        requestAnimationFrame(() => URL.revokeObjectURL(url));
      }
    } catch {
      setError("导出失败，请重试。");
    }
  }

  const hasSource = !upload || (custom && source === custom.sourceDataUrl &&
    (!rig.customLayout || JSON.stringify(rig.customLayout) === JSON.stringify(custom.layout)));
  const ready = Boolean(!busy && hasSource && stats && stats.loadedLayers && stats.loadedLayers === stats.totalLayers);

  function save() {
    if (upload && (!isSafeRasterImageDataUrl(source) || source.length > MAX_STORED_AVATAR_CHARS)) {
      setError("原图缺失或超过存储上限，请重新上传。原作未更改。");
      return;
    }
    const portrait = getSharedLiveAvatarEngine().portrait(stageCanvasRef.current, rig, PORTRAIT_SIZE);
    const snapshot = captureCompactPureWhiteSnapshot(portrait);
    if (!snapshot || !ready) {
      setError("形象还没准备好，请等预览显示后重试。");
      return;
    }
    const parsed = parseLiveAvatarRigConfig({ ...rig, updatedAt: Date.now() });
    if (!parsed.ok) { setError("参数不完整，请撤销或重置。"); return; }
    const saved = setLiveAvatarRig(parsed.value, {
      saveFromStudio: true,
      snapshotDataUrl: snapshot,
      customSourceDataUrl: upload ? source : null,
    });
    if (!saved) {
      setError("未能保存到本机，原头像和草稿已保留。请检查可用空间或存储权限后重试。");
      return;
    }
    toast("已应用到助理头像");
    onOpenChange(false);
  }

  const editor = { rig, edit: (next: Rig) => edit(next) };
  const clarityPreviewSrc = thumb?.rig === rig ? thumb.url
    : upload && source ? source : assetUrl(isMianmian(rig) ? MIANMIAN_PORTRAIT : manifest.previewAsset);
  const previewing = speaking || mood !== "idle" || wireframe || hidden.size || solo || Object.keys(overrides).length;
  const parts = (upload ? custom?.layers ?? [] : studioLayers(rig)).filter(l =>
    l.role !== "accessory" || (l.accessoryId && rig.appearance.accessories.includes(l.accessoryId)));
  const crop = { ...editor, rig: upload && !rig.customLayout && custom ? { ...rig, customLayout: custom.layout } : rig };

  function controls() {
    switch (tab) {
      case "appearance": return <CharacterPicker {...editor} />;
      case "eyes": return upload ? <CropEditor {...crop} groups={["eyeL", "eyeR"]} /> : <FaceEditor {...editor} eyes />;
      case "lips": return upload ? <CropEditor {...crop} groups={["mouth", "face"]} /> : <FaceEditor {...editor} eyes={false} />;
      case "palette": return <PaletteEditor {...editor} />;
      case "motion": return <MotionEditor {...editor} overrides={overrides} preview={setOverrides} />;
      case "expression": return <>
        <h3>平时的表情</h3>
        <div className="la-chip-row">
          {LIVE_AVATAR_EXPRESSION_OPTIONS.map(({ id, label }) =>
            <PocketButton key={id} size="sm" variant="ghost" className="la-option-chip"
              aria-pressed={rig.appearance.defaultExpression === id} data-testid={`live-avatar-expr-${id}`}
              onClick={() => { clearPreview(); edit({ ...rig, appearance: { ...rig.appearance, defaultExpression: id } }); }}>
              {label}
            </PocketButton>)}
        </div>
        <h3>试试不同状态 · 不保存</h3>
        <div className="la-mood-strip">
          {LIVE_AVATAR_STAGE_MOOD_OPTIONS.map(m =>
            <PocketButton size="sm" key={m.id} className="la-mood-pill" variant="ghost"
              data-testid={`live-avatar-mood-${m.id}`} aria-pressed={mood === m.id}
              onClick={() => setMood(m.id)}>{m.label}</PocketButton>)}
          <PocketButton variant="ghost" size="sm" className="la-mood-pill" data-testid="live-avatar-mood-speaking"
            aria-pressed={speaking} onClick={() => setSpeaking(!speaking)}>说话</PocketButton>
        </div>
      </>;
      case "layers": return <>
        <FramingEditor {...editor} />
        <div className="la-toggle">网格预览<PocketSwitch label="网格预览" checked={wireframe}
          disabled={stats?.backend === "canvas2d"} data-testid="live-avatar-toggle-wireframe" onCheckedChange={setWireframe} /></div>
        <LayerInspector layers={parts} hidden={hidden} setHidden={setHidden} solo={solo} setSolo={setSolo} />
        {stats && <div className="la-note mono" data-testid="live-avatar-telemetry">
          {stats.backend} · {stats.loadedLayers}/{stats.totalLayers} 图层 · {stats.totalTriangles} 三角面{stats.fps ? " · " + stats.fps + " FPS" : ""}
        </div>}
      </>;
      case "files": return <>
        <h3>图片和参数</h3>
        <div className="la-io-row">
          <PocketButton variant="soft" data-testid="live-avatar-upload-single-btn" disabled={busy} onClick={() => uploadInput.current?.click()}>
            <Upload size={14} /><span>上传单图</span>
          </PocketButton>
          <PocketButton variant="soft" data-testid="live-avatar-import-json-btn" disabled={busy} onClick={() => importInput.current?.click()}>
            <FolderInput size={14} /><span>导入参数</span>
          </PocketButton>
          <PocketButton variant="ghost" data-testid="live-avatar-export-png-btn" disabled={!ready} onClick={() => exportFile(true)}>
            <Download size={14} /><span>导出 PNG</span>
          </PocketButton>
          <PocketButton variant="ghost" data-testid="live-avatar-export-json-btn" onClick={() => exportFile(false)}>
            <Download size={14} /><span>导出 JSON</span>
          </PocketButton>
        </div>
        <p className="la-note">图片只在本机处理，支持 PNG、WebP、JPG，最大 10 MB。参数不包含原图，请保留原图以便再次导入。</p>
      </>;
    }
  }

  return (
    <PocketModal open={open} onOpenChange={onOpenChange} title="动态形象工坊" subtitle="选择造型，调整五官和表情，再应用到助理头像。"
      width={936} hideHeader className="la-studio-modal" overlayClassName="la-studio-overlay">
      <div className="la-studio-root" data-testid="live-avatar-diy-modal" onKeyDown={e => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
          e.preventDefault();
          travel(e.shiftKey ? "redo" : "undo");
        }
      }}>
        <header className="la-studio-topbar">
          <div className="la-studio-heading">
            {onReturnToPicker && <PocketIconButton aria-label="返回头像选择" data-testid="live-avatar-back-btn"
              onClick={() => { onOpenChange(false); onReturnToPicker(); }}><ArrowLeft size={17} /></PocketIconButton>}
            <strong>形象工坊</strong>
          </div>
          <PocketIconButton aria-label="关闭动态形象工坊" data-testid="live-avatar-close-btn" onClick={() => onOpenChange(false)}>
            <X size={17} />
          </PocketIconButton>
        </header>
        <div className="la-studio-body">
          <section className="la-stage" aria-label="实时预览">
            <div className="la-stage-frame" data-testid="live-avatar-stage-frame">
              {upload && !source ? <p>请选择原图</p> : <LiveAvatarCanvas rig={rig} size={320} mood={mood}
                speaking={speaking} interactive overrides={overrides} customLayers={upload ? custom : null}
                hiddenLayerIds={hidden} soloLayerId={solo} showWireframe={wireframe} canvasRef={stageCanvasRef}
                onStats={setStats} testId="live-avatar-studio-canvas" />}
            </div>
            <div className="la-stage-caption">
              <div className="la-stage-name">
                <strong>{name}</strong>
                {previewing ? <PocketButton size="sm" variant="soft" data-testid="live-avatar-clear-preview" onClick={clearPreview}>
                  结束试演
                </PocketButton> : <span>应用效果</span>}
              </div>
              <div className="la-multi-size-row" data-testid="live-avatar-multisize-preview">
                {/* Profile and sidebar display sizes used by the shared compositor. */}
                {[40, 22].map(size => <img key={size} src={clarityPreviewSrc} alt={size + "px 头像预览"} width={size} height={size} />)}
              </div>
            </div>
          </section>
          <section className="la-controls" aria-label="调整形象">
            <div className="la-studio-tabs" role="group" aria-label="编辑分类">
              {tabs.map(([key, label, Icon]) => <PocketButton variant="ghost" size="sm" key={key}
                className="la-studio-tab" aria-pressed={tab === key} data-testid={`live-avatar-tab-${key}`}
                onClick={() => navigate(key)}><Icon aria-hidden size={17} /><span>{upload && key === "lips" ? "嘴型" : label}</span></PocketButton>)}
            </div>
            <div key={tab} className="la-studio-scroll"
              onPointerDownCapture={e => { if ((e.target as HTMLElement).closest(".la-slider-track")) gesture.current = Symbol(); }}
              onPointerUpCapture={() => { gesture.current = undefined; }}
              onPointerCancelCapture={() => { gesture.current = undefined; }}
              onLostPointerCapture={() => { gesture.current = undefined; }}>
              {controls()}
            </div>
          </section>
        </div>
        <input ref={uploadInput} type="file" style={{ display: "none" }} accept="image/png,image/webp,image/jpeg" onChange={e => void importFile(e, true)} />
        <input ref={importInput} type="file" style={{ display: "none" }} accept=".json,application/json" onChange={e => void importFile(e, false)} />
        {error ? <div className="inline-alert" role="alert">{error}</div> : busy ? <div role="status">正在本机读取…</div> : null}
        <footer className="la-studio-footer">
          <div>
            <PocketIconButton aria-label="撤销" data-testid="live-avatar-undo-btn" disabled={!history.past.length} onClick={() => travel("undo")}>
              <Undo2 size={16} />
            </PocketIconButton>
            <PocketIconButton aria-label="重做" data-testid="live-avatar-redo-btn" disabled={!history.future.length} onClick={() => travel("redo")}>
              <Redo2 size={16} />
            </PocketIconButton>
            <PocketButton size="sm" variant="ghost" data-testid="live-avatar-reset-btn" onClick={() => {
              clearPreview(); edit(resetCharacter(rig));
            }}><RotateCcw size={13} />重置</PocketButton>
          </div>
          <div>
            <PocketButton size="sm" variant="ghost" data-testid="live-avatar-cancel-btn" onClick={() => onOpenChange(false)}>取消</PocketButton>
            <PocketButton size="sm" variant="primary" data-testid="live-avatar-save-btn" disabled={!ready} onClick={save}>
              保存并应用
            </PocketButton>
          </div>
        </footer>
      </div>
    </PocketModal>
  );
}
