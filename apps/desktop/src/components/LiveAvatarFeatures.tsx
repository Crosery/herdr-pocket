import { Check, Eye, EyeOff } from "lucide-react";
import {
  LIVE_AVATAR_OFFSET_MAX, LIVE_AVATAR_OFFSET_MIN, LIVE_AVATAR_PHYSICS_DEFAULT,
  LIVE_AVATAR_PHYSICS_MAX, LIVE_AVATAR_PHYSICS_MIN, LIVE_AVATAR_SCALE_MIN, LIVE_AVATAR_SCALE_MAX,
  type LiveAvatarCustomLayoutV1, type LiveAvatarRigConfigV1 as Rig,
} from "@herdr-pocket/protocol";
import { assetUrl } from "../lib/bridge";
import {
  EYE_SHAPES, FACE_CONTROLS, LIP_SHAPES, faceSettings, sculpt, type FaceControl,
} from "../lib/liveAvatar/faceShaping";
import { MIANMIAN_PORTRAIT, studioLayers } from "../lib/liveAvatar/faceArt";
import { LIVE_AVATAR_PRESET_LIST } from "../lib/liveAvatar/presets";
import { characterOf, switchCharacter, type Character } from "../lib/liveAvatar/studio";
import {
  LIVE_AVATAR_ACCESSORY_OPTIONS, LIVE_AVATAR_HAIR_SWATCHES, LIVE_AVATAR_IRIS_SWATCHES,
  type LiveAvatarLayerSpec, type LiveAvatarManualOverrides,
} from "../lib/liveAvatar/types";
import { LiveAvatarSlider } from "./LiveAvatarSlider";
import { PocketButton, PocketIconButton, PocketSwitch } from "./PocketUI";

export type Editor = { rig: Rig; edit: (rig: Rig) => void };

const characters: { id: Character; name: string; previewAsset: string }[] = [
  { id: "mianmian", name: "绵绵", previewAsset: MIANMIAN_PORTRAIT },
  ...LIVE_AVATAR_PRESET_LIST,
];

export function CharacterPicker({ rig, edit }: Editor) {
  const { accessories } = rig.appearance;
  const layers = studioLayers(rig);
  return <>
    <h3>选择角色</h3>
    <div className="la-preset-grid">
      {characters.map(({ id, name, previewAsset }) => (
        <PocketButton variant="ghost" className="la-preset-card" key={id} aria-pressed={characterOf(rig) === id}
          data-testid={`live-avatar-preset-${id}`} onClick={() => edit(switchCharacter(rig, id))}>
          <span className="la-card-art"><img alt="" src={assetUrl(previewAsset)} /></span>
          <span>{name}</span>
        </PocketButton>
      ))}
    </div>
    {rig.presetId !== "custom-upload" && <>
      <h3>配饰</h3>
      <div className="la-preset-grid la-accessories">
        {LIVE_AVATAR_ACCESSORY_OPTIONS.map(({ id, label }) => {
          const selected = accessories.includes(id);
          const art = layers.find(layer => layer.accessoryId === id);
          return <PocketButton key={id} variant="ghost" size="sm" className="la-preset-card" aria-pressed={selected}
            data-testid={`live-avatar-acc-${id}`} onClick={() => edit({
              ...rig, appearance: { ...rig.appearance, accessories: selected ? accessories.filter(a => a !== id) : [...accessories, id] },
            })}>
            {art && <span className="la-card-art"><img alt="" src={assetUrl(art.asset)} /></span>}
            <span>{label}</span>
          </PocketButton>;
        })}
      </div>
    </>}
  </>;
}

const eyeAxes: FaceControl[] = ["eyeWidth", "eyeHeight", "separation", "eyeY"];
const lipAxes: FaceControl[] = ["mouthWidth", "mouthHeight", "mouthY", "blush", "cheekY"];

export function FaceEditor({ rig, edit, eyes }: Editor & { eyes: boolean }) {
  const settings = faceSettings(rig);
  return <>
    <h3>{eyes ? "眼形" : "嘴形"}</h3>
    <div className="la-chip-row">
      {(eyes ? EYE_SHAPES : LIP_SHAPES).map(({ name, ...patch }) => (
        <PocketButton key={name} variant="ghost" size="sm" className="la-option-chip"
          aria-pressed={Object.entries(patch).every(([key, value]) => settings[key as FaceControl] === value)}
          onClick={() => edit(sculpt(rig, patch))}>
          {name}
        </PocketButton>
      ))}
    </div>
    {(eyes ? eyeAxes : lipAxes).map(id => {
      const { min, max, label, initial } = FACE_CONTROLS[id];
      return <LiveAvatarSlider key={id} label={label} min={min} max={max} value={settings[id]} step={1}
        defaultValue={initial} testId={`live-avatar-slider-${id}`} formatValue={n => n + "%"}
        onChange={value => edit(sculpt(rig, { [id]: value }))} />;
    })}
  </>;
}

export function PaletteEditor({ rig, edit }: Editor) {
  return <>{(["hair", "iris"] as const).map(group => {
    const key = group === "hair" ? "hairTintHex" : "irisTintHex";
    const swatches = group === "hair" ? LIVE_AVATAR_HAIR_SWATCHES : LIVE_AVATAR_IRIS_SWATCHES;
    return <section key={group}>
      <h3>{group === "hair" ? "发色" : "瞳色"}</h3>
      <div className="la-swatch-grid">
        {swatches.map(({ id, label, hex, preview }) => {
          const active = rig.appearance[key] === hex;
          return <PocketButton key={id} className="la-swatch-btn" variant="ghost" size="sm"
            aria-pressed={active} title={label} data-testid={`live-avatar-${group}-${id}`}
            onClick={() => edit({ ...rig, appearance: { ...rig.appearance, [key]: hex } })}>
            <span className="la-swatch-dot" style={{ background: preview }}>{active && <Check size={12} />}</span>
            <span>{label}</span>
          </PocketButton>;
        })}
      </div>
    </section>;
  })}</>;
}

const motion = [
  ["gaze", "跟随光标", "pointerFollow"], ["blink", "自动眨眼", "autoBlink"],
  ["breath", "自然呼吸", "autoBreath"], ["physics", "发丝摆动", "physicsStrength"],
] as const;
const axes = [
  ["angle-x", "头部左右", "angleX"], ["angle-y", "头部上下", "angleY"], ["angle-z", "歪头", "angleZ"],
  ["gaze-x", "视线左右", "gazeX"], ["gaze-y", "视线上下", "gazeY"], ["mouth", "嘴部开合", "mouthOpen"],
] as const;
const framing = [
  ["scale", "画幅缩放", "scale", LIVE_AVATAR_SCALE_MIN, LIVE_AVATAR_SCALE_MAX, 1],
  ["offset-x", "画面左右", "offsetX", LIVE_AVATAR_OFFSET_MIN, LIVE_AVATAR_OFFSET_MAX, 0],
  ["offset-y", "画面上下", "offsetY", LIVE_AVATAR_OFFSET_MIN, LIVE_AVATAR_OFFSET_MAX, 0],
] as const;

export function MotionEditor({ rig, edit, overrides, preview }: Editor & {
  overrides: LiveAvatarManualOverrides; preview: (v: LiveAvatarManualOverrides) => void;
}) {
  return <>
    <h3>动态效果</h3>
    <div className="la-toggle-list">
      {motion.map(([id, label, key]) => <div className="la-toggle" key={id}>
        {label}<PocketSwitch checked={!!rig.motion[key]} label={label} data-testid={`live-avatar-toggle-${id}`}
          onCheckedChange={on => edit({ ...rig, motion: { ...rig.motion,
            [key]: key === "physicsStrength" ? (on ? LIVE_AVATAR_PHYSICS_DEFAULT : 0) : on,
          } })} />
      </div>)}
    </div>
    <LiveAvatarSlider label="发丝与耳角弹性" min={LIVE_AVATAR_PHYSICS_MIN} max={LIVE_AVATAR_PHYSICS_MAX}
      defaultValue={LIVE_AVATAR_PHYSICS_DEFAULT} value={rig.motion.physicsStrength} testId="live-avatar-slider-physics"
      onChange={physicsStrength => edit({ ...rig, motion: { ...rig.motion, physicsStrength } })} />
    <details className="la-details">
      <summary>动作试演 · 不保存</summary>
      <PocketButton size="sm" variant="soft" onClick={() => preview({})}>释放手动锁定</PocketButton>
      {axes.map(([id, name, key]) => <LiveAvatarSlider key={id} label={name}
        min={key === "mouthOpen" ? 0 : -1} max={1} defaultValue={0}
        testId={`live-avatar-slider-${id}`} value={overrides[key] ?? 0}
        onChange={value => preview({ ...overrides, [key]: value })} />)}
    </details>
  </>;
}

export function FramingEditor({ rig, edit }: Editor) {
  return <>
    <h3>构图</h3>
    {framing.map(([id, name, key, min, max, initial]) => <LiveAvatarSlider key={id} label={name}
      min={min} max={max} step={0.01} defaultValue={initial} testId={`live-avatar-slider-${id}`}
      value={rig.appearance[key] ?? initial}
      onChange={value => edit({ ...rig, appearance: { ...rig.appearance, [key]: value } })} />)}
  </>;
}

export function CropEditor({ rig, edit, groups }: Editor & { groups: (keyof LiveAvatarCustomLayoutV1)[] }) {
  const layout = rig.customLayout;
  if (!layout) return <p>正在识别原图位置…</p>;
  const labels = { face: "脸部", eyeL: "左眼", eyeR: "右眼", mouth: "嘴部" };
  const move = (part: keyof LiveAvatarCustomLayoutV1, axis: 0 | 1, value: number) => {
    const rect: LiveAvatarCustomLayoutV1["face"] = [...layout[part]];
    rect[axis] = Math.min(value, 1 - rect[axis === 0 ? 2 : 3]);
    edit({ ...rig, customLayout: { ...layout, [part]: rect } });
  };
  return <>
    <h3>调整原图识别位置</h3>
    {groups.map(part => <section key={part}>
      {([0, 1] as const).map(axis => <LiveAvatarSlider key={axis} label={labels[part] + (axis ? "上下" : "左右")}
        min={0} max={1 - layout[part][axis === 0 ? 2 : 3]} step={0.005}
        value={layout[part][axis]} defaultValue={layout[part][axis]} onChange={v => move(part, axis, v)} />)}
    </section>)}
  </>;
}

export function LayerInspector({ layers, hidden, solo, setHidden, setSolo }: {
  layers: LiveAvatarLayerSpec[]; hidden: Set<string>; solo: string | null;
  setHidden: (next: Set<string>) => void; setSolo: (id: string | null) => void;
}) {
  return <details className="la-details">
    <summary>查看分层 · 不保存</summary>
    {layers.map(layer => {
      const muted = hidden.has(layer.id);
      return <div className="la-layer-row" key={layer.id}>
        <span>{layer.label}</span>
        <PocketIconButton size="sm" aria-label={(muted ? "显示" : "隐藏") + layer.label}
          onClick={() => {
            const next = new Set(hidden);
            if (muted) next.delete(layer.id);
            else next.add(layer.id);
            setHidden(next);
          }}>{muted ? <EyeOff size={14} /> : <Eye size={14} />}</PocketIconButton>
        <PocketButton variant="ghost" size="sm" className="la-option-chip" aria-pressed={solo === layer.id}
          aria-label={"单独查看" + layer.label} onClick={() => setSolo(solo === layer.id ? null : layer.id)}>独显</PocketButton>
      </div>;
    })}
  </details>;
}
