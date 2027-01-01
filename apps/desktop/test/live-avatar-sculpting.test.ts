import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createDefaultLiveAvatarRig, parseLiveAvatarRigConfig, type LiveAvatarRigConfigV1 as Rig,
} from "@herdr-pocket/protocol";
import { assistantAvatarStore, isLiveAvatarActive, setLiveAvatarDiyEnabled, setLiveAvatarRig } from "../src/lib/assistantAvatarStore.ts";
import { registerGlobalAppearanceSyncPublisher } from "../src/lib/appearanceSyncBus.ts";
import { evaluateLiveAvatarPose } from "../src/lib/liveAvatar/deform.ts";
import { MIANMIAN_PORTRAIT, studioLayers } from "../src/lib/liveAvatar/faceArt.ts";
import {
  FACE_CONTROLS, blushAmount, createMianmianRig, faceSettings, fittedLayerRect, sculpt, type FaceControl,
} from "../src/lib/liveAvatar/faceShaping.ts";
import { DEFAULT_CUSTOM_SPLIT_LAYOUT, MAX_STORED_AVATAR_CHARS, storableAvatarSource } from "../src/lib/liveAvatar/localSplitter.ts";
import { createLiveAvatarPhysicsState } from "../src/lib/liveAvatar/physics.ts";
import { LIVE_AVATAR_PRESET_LIST } from "../src/lib/liveAvatar/presets.ts";
import { editStudio, newStudio, resetCharacter, switchCharacter } from "../src/lib/liveAvatar/studio.ts";

function roundTrip(rig: Rig) {
  const parsed = parseLiveAvatarRigConfig(JSON.parse(JSON.stringify(rig)));
  assert.equal(parsed.ok, true);
  return parsed.value;
}

test("每个五官调节轴从最小到最大都能走完协议往返，并真正改变对应绘制层", () => {
  for (const { id, layers } of LIVE_AVATAR_PRESET_LIST) {
    const untouched = createDefaultLiveAvatarRig(id);
    for (const layer of layers) assert.deepEqual(fittedLayerRect(untouched, layer), layer.rect);
    const art = studioLayers(sculpt(untouched, {}));
    for (const key of Object.keys(FACE_CONTROLS) as FaceControl[]) {
      const { min, max } = FACE_CONTROLS[key];
      const low = roundTrip(sculpt(untouched, { [key]: min }));
      const high = roundTrip(sculpt(untouched, { [key]: max }));
      assert.equal(faceSettings(low)[key], min);
      assert.equal(faceSettings(high)[key], max);
      const parts = key.startsWith("mouth") ? ["mouth_open", "mouth_closed", "mouth_o", "mouth_smile"] :
        key === "cheekY" || key === "blush" ? ["cheek"] : ["eye_l_iris", "eye_r_iris", "eye_l_sclera", "eye_r_lashes", "eye_closed", "eye_starry"];
      for (const role of parts) {
        const layer = art.find(part => part.role === role)!;
        assert.notDeepEqual(fittedLayerRect(low, layer), fittedLayerRect(high, layer), id + "/" + key + "/" + role);
      }
      for (const layer of art) {
        for (const rig of [low, high]) {
          const [x, y, w, h] = fittedLayerRect(rig, layer);
          assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1 && y + h <= 1, layer.id);
        }
      }
    }
  }
});

test("绵绵的粉结、发卡和笑口来自同一张原画，腮红可调；旧棉羊和上传图仍用各自的原始布局", () => {
  const rig = roundTrip(createMianmianRig());
  const idle = (rig: Rig) => evaluateLiveAvatarPose({
    rig, physics: createLiveAvatarPhysicsState(), mood: "idle",
    elapsedSec: 0, dtSec: 0, pointerX: 0, pointerY: 0, pointerActive: false, reducedMotion: true,
  });
  assert.equal(idle(rig).mouthKind, "open");
  assert.equal(idle(createDefaultLiveAvatarRig("cloud-lamb")).mouthKind, "closed");
  assert.equal(blushAmount(sculpt(rig, { blush: 0 })), 0);
  assert.equal(blushAmount(sculpt(rig, { blush: 100 })), 1);
  const painted = studioLayers(rig).filter(l => l.role !== "accessory");
  assert.deepEqual(painted.map(l => l.asset), [MIANMIAN_PORTRAIT]);
  assert.deepEqual(painted[0]!.rect, [0, 0, 1, 1]);
  const original = switchCharacter(rig, "cloud-lamb");
  assert.ok(studioLayers(original).every(l => l.asset !== MIANMIAN_PORTRAIT));
  assert.equal(studioLayers(original).some(l => l.role === "ribbon"), false);
  const uploaded = roundTrip({ ...rig, id: "live-rig:custom-upload", presetId: "custom-upload", customLayout: DEFAULT_CUSTOM_SPLIT_LAYOUT });
  assert.equal(sculpt(uploaded, { eyeY: 1 }), uploaded);
  assert.equal(resetCharacter(uploaded).presetId, "custom-upload");
});

test("一次拖动只撤销一次，恢复及切换角色后保存的参数确实驱动当前头像", () => {
  const initial = newStudio(null, null);
  const drag = Symbol();
  let state = initial;
  for (const eyeWidth of [FACE_CONTROLS.eyeWidth.min, FACE_CONTROLS.eyeWidth.max]) {
    state = editStudio(state, { type: "edit", next: { rig: sculpt(state.current.rig, { eyeWidth }), source: null }, drag });
  }
  assert.equal(state.past.length, 1);
  const undone = editStudio(state, { type: "undo" });
  assert.equal(undone.current, initial.current);
  const redone = editStudio(undone, { type: "redo" });
  assert.equal(redone.current, state.current);
  const shape = faceSettings(redone.current.rig);
  const switched = switchCharacter(redone.current.rig, "snow-fox");
  assert.deepEqual(faceSettings(switched), shape);
  const reset = resetCharacter(switched);
  assert.notDeepEqual(faceSettings(reset), shape);
  const saved = assistantAvatarStore.get();
  try {
    setLiveAvatarDiyEnabled(true, { fromRemote: true });
    setLiveAvatarRig(switched, { activate: true, fromRemote: true });
    const applied = assistantAvatarStore.get();
    assert.equal(isLiveAvatarActive(applied.avatarId, applied.liveAvatarDiyEnabled, applied.liveAvatarRig), true);
    assert.equal(applied.avatarId, switched.id);
    assert.deepEqual(faceSettings(applied.liveAvatarRig!), shape);
    const iris = studioLayers(switched).find(layer => layer.role === "eye_r_iris")!;
    assert.deepEqual(fittedLayerRect(applied.liveAvatarRig!, iris), fittedLayerRect(switched, iris));
  } finally {
    assistantAvatarStore.set(saved);
  }
});


test("单图按存储字符预算处理：不动小图，大图压缩，超预算不交给头像存储", () => {
  const image = "data:image/webp;base64,";
  const within = image + "A".repeat(MAX_STORED_AVATAR_CHARS - image.length);
  const large = within + "AAAA";
  const compact = image + "AAAA";
  const encoder = { toDataURL(format?: string) {
    assert.equal(format, "image/webp");
    return compact;
  } };
  assert.equal(storableAvatarSource(within, encoder), within);
  assert.equal(storableAvatarSource(large, encoder), compact);
  for (const rejected of [large, "data:,"]) {
    assert.throws(() => storableAvatarSource(large, { toDataURL: () => rejected }), /存储上限.*原作未更改/);
  }
});

test("绵绵蝴蝶结、发夹及构图不随光标移动，主动开启后只有视线跟随；手动试演仍能转头", () => {
  const base = roundTrip(createMianmianRig());
  assert.equal(base.motion.pointerFollow, false);
  for (const pointerFollow of [false, true]) {
    const rig = { ...base, motion: { ...base.motion, pointerFollow } };
    const physics = createLiveAvatarPhysicsState();
    for (const pointerX of [-1, 0, 1]) for (const pointerY of [-1, 0, 1]) {
      const input = {
        rig, physics, mood: "idle" as const, pointerX, pointerY, pointerActive: true,
        elapsedSec: 1, dtSec: 1 / 60, reducedMotion: false,
      };
      const pose = evaluateLiveAvatarPose(input);
      assert.deepEqual([pose.angleX, pose.angleY, pose.angleZ, pose.sway, pose.offsetX, pose.offsetY], [0, 0, 0, 0, 0, 0]);
      if (!pointerFollow) assert.deepEqual([pose.gazeX, pose.gazeY], [0, 0]);
      if (pointerFollow && pointerX === -1 && pointerY === -1) {
        assert.ok(pose.gazeX < 0 && pose.gazeY < 0);
      }
      const manual = evaluateLiveAvatarPose({ ...input, reducedMotion: true,
        overrides: { angleX: pointerX, angleY: pointerY, angleZ: pointerX } });
      assert.deepEqual([manual.angleX, manual.angleY, manual.angleZ], [pointerX, pointerY, pointerX]);
    }
  }
});
test("工坊保存：逐个模拟配额耗尽，不覆盖当前头像、原图及开关，不发布，重试一次生效", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const saved = assistantAvatarStore.get();
  const slots = new Map<string, string>();
  const published: object[] = [];
  let failAt = -1;
  let writes = 0;
  function quota() {
    if (writes++ === failAt) throw new DOMException("No space", "QuotaExceededError");
  }
  const storage = {
    getItem(key: string) { return slots.get(key) ?? null; },
    setItem(key: string, value: string) { quota(); slots.set(key, value); },
    removeItem(key: string) { quota(); slots.delete(key); },
  };
  try {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
    registerGlobalAppearanceSyncPublisher(patch => published.push(patch));
    const old = { ...createDefaultLiveAvatarRig(), id: "live-rig:custom-saved", presetId: "custom-upload" } satisfies Rig;
    setLiveAvatarRig(old, { activate: true, fromRemote: true, snapshotDataUrl: "data:image/png;base64,AAAA", customSourceDataUrl: "data:image/png;base64,BBBB" });
    setLiveAvatarDiyEnabled(false, { fromRemote: true });
    const original = assistantAvatarStore.get();
    const persisted = new Map(slots);
    const draft = createMianmianRig();
    const apply = () => setLiveAvatarRig(draft, { saveFromStudio: true, snapshotDataUrl: "data:image/png;base64,CCCC", customSourceDataUrl: null });
    // Rig, avatar id, old source removal, new snapshot and enabled flag.
    const writeCount = 5;
    for (failAt = 0; failAt < writeCount; failAt++) {
      writes = 0;
      assert.equal(apply(), null);
      assert.equal(assistantAvatarStore.get(), original);
      assert.deepEqual(slots, persisted);
      assert.deepEqual(published, []);
    }
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("blocked"); } });
    assert.equal(apply(), null);
    assert.equal(assistantAvatarStore.get(), original);
    assert.deepEqual(published, []);
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
    failAt = -1;
    writes = 0;
    assert.deepEqual(apply(), draft);
    assert.equal(writes, writeCount);
    assert.equal(isLiveAvatarActive(), true);
    assert.equal(assistantAvatarStore.get().avatarId, draft.id);
    assert.deepEqual(published, [{ avatarId: draft.id, liveAvatarRig: draft, liveAvatarDiyEnabled: true }]);
  } finally {
    registerGlobalAppearanceSyncPublisher(null);
    assistantAvatarStore.set(saved);
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
