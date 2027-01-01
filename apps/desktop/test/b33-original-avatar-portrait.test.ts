import { test } from "node:test";
import assert from "node:assert/strict";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Mount the shipping component, not a hand-built renderer. Decode the same
// official asset as the assistant picker, independently of studioLayers().
const entry = String.raw`
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { LiveAvatarCanvas } from "/src/components/LiveAvatarCanvas.tsx";
import { ASSISTANT_AVATAR_OPTIONS } from "/src/lib/assistantAvatarStore.ts";
import { assetUrl } from "/src/lib/bridge.ts";
import { FACE_CONTROLS, sculpt } from "/src/lib/liveAvatar/faceShaping.ts";
import { newStudio } from "/src/lib/liveAvatar/studio.ts";
import { getSharedLiveAvatarEngine } from "/src/lib/liveAvatar/sharedEngine.ts";
import { LIVE_AVATAR_ACCESSORY_OPTIONS, LIVE_AVATAR_EXPRESSION_OPTIONS,
  LIVE_AVATAR_HAIR_SWATCHES, LIVE_AVATAR_IRIS_SWATCHES } from "/src/lib/liveAvatar/types.ts";

function pixels(canvas) {
  return canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
}
function differences(a, b, box) {
  const width = Math.sqrt(a.length / 4);
  const [left, top, right, bottom] = box ?? [0, 0, width, width];
  if (a.length !== b.length) throw Error("portrait dimensions changed");
  let count = 0;
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
    const i = (y * width + x) * 4;
    if (a[i] !== b[i] || a[i+1] !== b[i+1] || a[i+2] !== b[i+2] || a[i+3] !== b[i+3]) count++;
  }
  return count;
}

window.run = async () => {
  const original = new Image();
  original.src = assetUrl(ASSISTANT_AVATAR_OPTIONS.find(option => option.id === "xiaoyang-color").asset);
  await original.decode();
  const size = original.naturalWidth;
  const expected = side => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = side;
    canvas.getContext("2d", { alpha:false }).drawImage(original, 0, 0, side, side);
    return pixels(canvas);
  };
  const reference = expected(size);
  const rig = newStudio(null, null).current.rig;
  const engine = getSharedLiveAvatarEngine();
  const root = createRoot(document.getElementById("test"));
  const canvasRef = { current: null };
  const draw = (next, extra={}) => {
    flushSync(() => root.render(createElement(LiveAvatarCanvas, {
      size, canvasRef, rig:next, reducedMotion:true, ...extra,
    })));
    return pixels(canvasRef.current);
  };
  const portrait = side => pixels(engine.portrait(canvasRef.current, rig, side));
  const withLook = appearance => ({...rig, appearance:{ ...rig.appearance, ...appearance }});
  const checks = {};
  const check = (name, passed) => { checks[name] = passed; };
  // Regions in the native portrait, not layout coordinates.
  const eyeL = [98, 143, 137, 175], eyeR = [176, 131, 205, 160];
  const cheeks = [109, 180, 132, 193], mouth = [152, 180, 178, 201];
  const bow = [157, 4, 239, 85], clip = [77, 107, 99, 119];
  try {
    const stats = await new Promise(onStats => draw(rig, { onStats }));
    check("decoded", stats.loadedLayers > 0 && stats.loadedLayers === stats.totalLayers);
    const stage = pixels(canvasRef.current);
    check("stage matches every original pixel", differences(stage, reference) === 0);
    // Saved thumbnail and static sidebar slot each take a distinct compositor path.
    for (const side of [128, 22]) {
      check("portrait " + side, differences(portrait(side), expected(side)) === 0);
    }
    check("sidebar", differences(draw(rig, { size:22, interactive:false }), expected(22)) === 0);

    for (const [key,{min,max}] of Object.entries(FACE_CONTROLS)) {
      const lo = draw(sculpt(rig, {[key]:min})), hi = draw(sculpt(rig, {[key]:max}));
      const boxes = key.startsWith("mouth") ? [mouth] : key === "blush" || key === "cheekY" ? [cheeks] : [eyeL, eyeR];
      check(key, boxes.every(box => differences(lo, hi, box) > 0) && differences(lo, hi, bow) === 0);
    }
    const hair = draw(withLook({hairTintHex:LIVE_AVATAR_HAIR_SWATCHES.find(c => c.id === "iceblue").hex}));
    check("hair color", differences(hair, reference, [113, 60, 140, 110]) > 0);
    for (const [name,box] of Object.entries({ clip, eyeR, mouth, silk:[180,20,198,37] })) {
      check("hair preserves " + name, differences(hair,reference,box) === 0);
    }
    const dyed = withLook({irisTintHex:LIVE_AVATAR_IRIS_SWATCHES.find(c => c.id === "amber").hex});
    const irises = draw(dyed);
    check("iris only", [eyeL, eyeR].every(box => differences(irises, reference, box) > 0) &&
      differences(irises, reference, mouth) === 0 && differences(irises, reference, bow) === 0);
    check("saved edit", differences(irises, pixels(engine.portrait(canvasRef.current, dyed, size))) === 0);
    for (const {id} of LIVE_AVATAR_ACCESSORY_OPTIONS) {
      const withAccessory = withLook({accessories:[id]});
      check(id, differences(draw(withAccessory), reference) > 0);
      const hidden = draw(withAccessory, { hiddenLayerIds:new Set(["acc_" + id]) });
      check("hide " + id, differences(hidden, reference) === 0);
    }
    for (const {id} of LIVE_AVATAR_EXPRESSION_OPTIONS) {
      const face = draw(withLook({defaultExpression:id}));
      check("expression " + id, id === "idle" ? differences(face, reference) === 0 :
        differences(face, reference, eyeL) > 0 && differences(face, reference, bow) === 0);
    }
    for (const gazeX of [-1, 1]) for (const gazeY of [-1, 1]) {
      const shifted = draw(rig, {overrides:{gazeX, gazeY}});
      const changed = differences(shifted, reference);
      check("only pupils move " + [gazeX,gazeY], changed > 0 && changed === differences(shifted, reference,[105,130,209,179]));
    }
    const turned = draw(rig, {overrides:{angleX:1, angleZ:-1}});
    check("manual turn", differences(turned, reference, eyeL) > 0);
    check("no preview in save", differences(portrait(size), reference) === 0);
    check("framing", differences(draw(withLook({scale:0.9, offsetX:0.05})), reference, eyeL) > 0);
    check("reset", differences(draw(rig), reference) === 0);
    return checks;
  } finally { flushSync(() => root.unmount()); }
};
`;

test("绵绵舞台、侧栏和保存来自同张原画，局部编辑保留画面，试演不写入头像", async t => {
  // Include the chooser so Vite pre-bundles react-dom and its client together.
  await runRendererProbe(t, { entry, entries: ["src/components/LiveAvatarCanvas.tsx", "src/components/AssistantAvatarChooser.tsx"] }, async page => {
    const checks = await page.evalJson("window.run()");
    assert.equal(checks.decoded, true);
    assert.deepEqual(Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name), []);
  });
});
