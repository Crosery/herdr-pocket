/**
 * Pure deterministic 2.5D pose evaluation and per-vertex mesh deformation.
 * Handles head yaw/pitch/roll parallax, breathing, natural asymmetric blinking,
 * ocular gaze displacement, talking mouth morphing, and hair/ear/accessory spring sway.
 */
import type { LiveAvatarExpressionId, LiveAvatarRigConfigV1 } from "@herdr-pocket/protocol";
import type { CompanionMood } from "../assistantAvatarStore";
import type { LayerMesh } from "./mesh";
import {
  stepLiveAvatarPhysics,
  type LiveAvatarPhysicsState,
} from "./physics";
import type { LiveAvatarLayerSpec, LiveAvatarManualOverrides } from "./types";

const TWO_PI = Math.PI * 2;
export const LIVE_BREATH_FREQ_HZ = 0.29;
export const LIVE_SWAY_FREQ_HZ = 0.17;
export const LIVE_BLINK_CYCLE_SEC = 3.9;
export const LIVE_BLINK_CLOSE_SEC = 0.068;
export const LIVE_BLINK_HOLD_SEC = 0.024;
export const LIVE_BLINK_OPEN_SEC = 0.12;
export const LIVE_DOUBLE_BLINK_OFFSET_SEC = 0.28;
export const LIVE_DOUBLE_BLINK_PERIOD = 3;

export const HEAD_PARALLAX_X_SCALE = 0.044;
export const HEAD_PARALLAX_Y_SCALE = 0.032;
export const HEAD_ROLL_MAX_RAD = 0.135;
export const GAZE_MAX_SHIFT_X = 0.024;
export const GAZE_MAX_SHIFT_Y = 0.017;
export const HIGHLIGHT_EXTRA_PARALLAX = 0.18;
export const BREATH_AMP_Y = 0.011;
export const BREATH_SHOULDER_SCALE = 0.018;
export const HOP_AMP_Y = 0.036;

export interface LiveAvatarEvaluatedPose {
  angleX: number; // -1..1
  angleY: number; // -1..1
  angleZ: number; // -1..1
  gazeX: number;  // -1..1
  gazeY: number;  // -1..1
  eyeOpenL: number; // 0..1
  eyeOpenR: number; // 0..1
  eyeSmileWeight: number; // 0..1
  eyeClosedWeight: number; // 0..1
  eyeStarryWeight: number; // 0..1
  mouthOpen: number; // 0..1
  mouthKind: "closed" | "smile" | "open" | "o";
  breath: number; // -1..1
  sway: number;   // -1..1
  hopY: number;   // normalized canvas offset
  hairFrontX: number;
  hairFrontY: number;
  hairBackX: number;
  hairBackY: number;
  earL: number;
  earR: number;
  accessoryX: number;
  accessoryY: number;
  scale: number;
  offsetX: number;
  offsetY: number;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function clampUnit(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(-1, Math.min(1, v));
}

function singleBlinkCurve(localSec: number): number {
  if (localSec < 0) return 1;
  if (localSec < LIVE_BLINK_CLOSE_SEC) {
    const t = localSec / LIVE_BLINK_CLOSE_SEC;
    return 1 - t * t;
  }
  const afterClose = localSec - LIVE_BLINK_CLOSE_SEC;
  if (afterClose < LIVE_BLINK_HOLD_SEC) return 0;
  const afterHold = afterClose - LIVE_BLINK_HOLD_SEC;
  if (afterHold < LIVE_BLINK_OPEN_SEC) {
    const t = afterHold / LIVE_BLINK_OPEN_SEC;
    const easeOut = 1 - (1 - t) * (1 - t);
    return easeOut;
  }
  return 1;
}

/** Deterministic asymmetric blink openness (1 = fully open, 0 = closed). */
export function evaluateLiveBlink(elapsedSec: number): number {
  if (!Number.isFinite(elapsedSec) || elapsedSec < 0) return 1;
  const cycleIdx = Math.floor(elapsedSec / LIVE_BLINK_CYCLE_SEC);
  const inCycle = elapsedSec - cycleIdx * LIVE_BLINK_CYCLE_SEC;
  const start = LIVE_BLINK_CYCLE_SEC * 0.64;
  let open = singleBlinkCurve(inCycle - start);
  if (cycleIdx % LIVE_DOUBLE_BLINK_PERIOD === 1) {
    open = Math.min(open, singleBlinkCurve(inCycle - (start + LIVE_DOUBLE_BLINK_OFFSET_SEC)));
  }
  return clamp01(open);
}

export interface EvaluateLiveAvatarPoseInput {
  rig: LiveAvatarRigConfigV1;
  physics: LiveAvatarPhysicsState;
  mood: CompanionMood;
  elapsedSec: number;
  dtSec: number;
  pointerX: number; // -1..1
  pointerY: number; // -1..1
  pointerActive: boolean;
  speaking?: boolean;
  overrides?: LiveAvatarManualOverrides;
  reducedMotion?: boolean;
}

interface MoodBaseline {
  headX: number;
  headY: number;
  headZ: number;
  gazeX: number;
  gazeY: number;
  mouthOpen: number;
  mouthKind: "closed" | "smile" | "open" | "o";
  eyeSmile: number;
  eyeStarry: number;
}

function moodBaseline(
  mood: CompanionMood,
  defaultExpr: LiveAvatarExpressionId,
  elapsedSec: number,
  speaking: boolean,
): MoodBaseline {
  const wanderX = Math.sin(elapsedSec * 0.42 * TWO_PI) * 0.22;
  const wanderY = Math.cos(elapsedSec * 0.31 * TWO_PI) * 0.12;

  let headX = wanderX * 0.45;
  let headY = wanderY * 0.35;
  let headZ = Math.sin(elapsedSec * LIVE_SWAY_FREQ_HZ * TWO_PI) * 0.2;
  let gazeX = wanderX;
  let gazeY = wanderY;
  let mouthOpen = 0;
  let mouthKind: "closed" | "smile" | "open" | "o" = "closed";
  let eyeSmile = defaultExpr === "happy" ? 1 : 0;
  let eyeStarry = defaultExpr === "starry" ? 1 : 0;

  if (mood === "happy" || mood === "greeting") {
    headZ += 0.22 + Math.sin(elapsedSec * 0.9 * TWO_PI) * 0.14;
    headY -= 0.14;
    eyeSmile = 0.92;
    mouthKind = "open";
    mouthOpen = 0.65;
  } else if (mood === "thinking" || mood === "searching" || mood === "coding") {
    headX = -0.26 + Math.sin(elapsedSec * 0.55 * TWO_PI) * 0.28;
    headY = -0.24 + Math.cos(elapsedSec * 0.4 * TWO_PI) * 0.14;
    headZ = -0.28;
    gazeX = -0.35 + Math.sin(elapsedSec * 0.62 * TWO_PI) * 0.45;
    gazeY = -0.35;
    eyeSmile = 0;
    mouthKind = "o";
    mouthOpen = 0.32 + Math.sin(elapsedSec * 1.4 * TWO_PI) * 0.12;
  } else if (mood === "listening" || mood === "curious" || mood === "schedule" || mood === "telemetry") {
    headZ = -0.24;
    headY = 0.1;
    mouthKind = "smile";
    mouthOpen = 0.18;
  } else if (mood === "alert") {
    headZ = -0.15;
    headY = -0.18;
    eyeStarry = 0.65;
    eyeSmile = 0;
    mouthKind = "o";
    mouthOpen = 0.52;
  } else if (mood === "sleepy") {
    headZ = 0.35;
    headY = 0.32;
    mouthKind = "closed";
    mouthOpen = 0;
  } else if (defaultExpr === "happy") {
    mouthKind = "open";
    mouthOpen = 0.55;
  } else if (defaultExpr === "focused") {
    headZ *= 0.4;
    mouthKind = "closed";
  }

  if (speaking) {
    const syllable =
      0.38 +
      0.32 * Math.sin(elapsedSec * 4.4 * TWO_PI) +
      0.22 * Math.sin(elapsedSec * 7.1 * TWO_PI + 0.9);
    mouthOpen = clamp01(syllable);
    mouthKind = mouthOpen > 0.62 ? "open" : mouthOpen > 0.28 ? "o" : "smile";
  }

  return { headX, headY, headZ, gazeX, gazeY, mouthOpen, mouthKind, eyeSmile, eyeStarry };
}

export function evaluateLiveAvatarPose(input: EvaluateLiveAvatarPoseInput): LiveAvatarEvaluatedPose {
  const { rig, physics, mood, elapsedSec, dtSec, pointerX, pointerY, pointerActive, overrides, reducedMotion } = input;
  const speaking = Boolean(input.speaking);
  const t = Number.isFinite(elapsedSec) ? Math.max(0, elapsedSec) : 0;
  const scale = Number.isFinite(rig.appearance.scale) ? (rig.appearance.scale as number) : 1;
  const offsetX = Number.isFinite(rig.appearance.offsetX) ? (rig.appearance.offsetX as number) : 0;
  const offsetY = Number.isFinite(rig.appearance.offsetY) ? (rig.appearance.offsetY as number) : 0;

  if (reducedMotion) {
    const defaultExpr = rig.appearance.defaultExpression;
    return {
      angleX: clampUnit(overrides?.angleX ?? 0),
      angleY: clampUnit(overrides?.angleY ?? 0),
      angleZ: clampUnit(overrides?.angleZ ?? 0),
      gazeX: clampUnit(overrides?.gazeX ?? 0),
      gazeY: clampUnit(overrides?.gazeY ?? 0),
      eyeOpenL: defaultExpr === "wink" ? 0.1 : 1,
      eyeOpenR: 1,
      eyeSmileWeight: defaultExpr === "happy" ? 1 : 0,
      eyeClosedWeight: 0,
      eyeStarryWeight: defaultExpr === "starry" ? 1 : 0,
      mouthOpen: clamp01(overrides?.mouthOpen ?? 0),
      mouthKind: defaultExpr === "happy" ? "open" : "closed",
      breath: 0,
      sway: 0,
      hopY: 0,
      hairFrontX: 0,
      hairFrontY: 0,
      hairBackX: 0,
      hairBackY: 0,
      earL: 0,
      earR: 0,
      accessoryX: 0,
      accessoryY: 0,
      scale,
      offsetX,
      offsetY,
    };
  }

  const base = moodBaseline(mood, rig.appearance.defaultExpression, t, speaking);
  const follow = rig.motion.pointerFollow && pointerActive;
  const px = clampUnit(pointerX);
  const py = clampUnit(pointerY);

  const targetHeadX = clampUnit(
    overrides?.angleX !== undefined ? overrides.angleX : follow ? px * 0.78 + base.headX * 0.25 : base.headX,
  );
  const targetHeadY = clampUnit(
    overrides?.angleY !== undefined ? overrides.angleY : follow ? py * 0.65 + base.headY * 0.25 : base.headY,
  );
  const targetHeadZ = clampUnit(
    overrides?.angleZ !== undefined ? overrides.angleZ : follow ? px * 0.34 + base.headZ * 0.45 : base.headZ,
  );
  const targetGazeX = clampUnit(
    overrides?.gazeX !== undefined ? overrides.gazeX : follow ? px * 0.95 : base.gazeX,
  );
  const targetGazeY = clampUnit(
    overrides?.gazeY !== undefined ? overrides.gazeY : follow ? py * 0.85 : base.gazeY,
  );
  const targetMouthOpen = clamp01(
    overrides?.mouthOpen !== undefined ? overrides.mouthOpen : base.mouthOpen,
  );

  stepLiveAvatarPhysics(
    physics,
    {
      headX: targetHeadX,
      headY: targetHeadY,
      headZ: targetHeadZ,
      gazeX: targetGazeX,
      gazeY: targetGazeY,
      mouthOpen: targetMouthOpen,
      physicsStrength: rig.motion.physicsStrength,
    },
    dtSec,
  );

  const breath = rig.motion.autoBreath ? Math.sin(t * LIVE_BREATH_FREQ_HZ * TWO_PI) : 0;
  const sway = rig.motion.autoBreath ? Math.sin(t * LIVE_SWAY_FREQ_HZ * TWO_PI + 0.5) : 0;
  const blink = rig.motion.autoBlink ? evaluateLiveBlink(t) : 1;

  const isWink = rig.appearance.defaultExpression === "wink" && mood === "idle";
  const isSleepy = mood === "sleepy";
  const eyeOpenL = isWink ? 0.04 : isSleepy ? 0.25 * blink : blink;
  const eyeOpenR = isSleepy ? 0.25 * blink : blink;

  const eyeSmileWeight = base.eyeSmile;
  const eyeClosedWeight = eyeSmileWeight > 0.5 ? 0 : clamp01(1 - Math.min(eyeOpenL, eyeOpenR) * 1.15);
  const eyeStarryWeight = base.eyeStarry;

  const finalMouthOpen = clamp01(physics.mouthOpen.value);
  let mouthKind = base.mouthKind;
  if (overrides?.mouthOpen !== undefined) {
    mouthKind = finalMouthOpen > 0.58 ? "open" : finalMouthOpen > 0.24 ? "o" : finalMouthOpen > 0.08 ? "smile" : "closed";
  }

  return {
    angleX: physics.headX.value,
    angleY: physics.headY.value,
    angleZ: physics.headZ.value,
    gazeX: physics.gazeX.value,
    gazeY: physics.gazeY.value,
    eyeOpenL,
    eyeOpenR,
    eyeSmileWeight,
    eyeClosedWeight,
    eyeStarryWeight,
    mouthOpen: finalMouthOpen,
    mouthKind,
    breath,
    sway,
    hopY: physics.hopY.value * HOP_AMP_Y,
    hairFrontX: physics.hairFrontX.value,
    hairFrontY: physics.hairFrontY.value,
    hairBackX: physics.hairBackX.value,
    hairBackY: physics.hairBackY.value,
    earL: physics.earL.value,
    earR: physics.earR.value,
    accessoryX: physics.accessoryX.value,
    accessoryY: physics.accessoryY.value,
    scale,
    offsetX,
    offsetY,
  };
}

/**
 * Computes deformed 2D canvas positions (in 0..1 space) into `out` (same length as `mesh.basePositions`).
 * Guaranteed finite for all finite inputs.
 */
export function deformLayerMeshVertices(
  mesh: LayerMesh,
  layer: LiveAvatarLayerSpec,
  pose: LiveAvatarEvaluatedPose,
  headPivot: [number, number],
  out: Float32Array,
  extraOffsetX = 0,
  extraOffsetY = 0,
): Float32Array {
  const base = mesh.basePositions;
  const uvs = mesh.uvs;
  const count = mesh.vertexCount;
  const [hpX, hpY] = headPivot;
  const [rx, ry, rw, rh] = mesh.rect;

  const isBody = layer.role === "body_collar";
  const isFrontHair = layer.role === "front_hair";
  const isBackHair = layer.role === "back_hair";
  const isEarL = layer.role === "ear_l";
  const isEarR = layer.role === "ear_r";
  const isAccessory = layer.role === "accessory";
  const isIris = layer.role === "eye_l_iris" || layer.role === "eye_r_iris" || layer.role === "eye_starry";
  const isHighlight = layer.role === "eye_l_highlight" || layer.role === "eye_r_highlight";
  const isSclera = layer.role === "eye_l_sclera" || layer.role === "eye_r_sclera";
  const isLashes = layer.role === "eye_l_lashes" || layer.role === "eye_r_lashes";

  // Head rotation & translation
  const headRoll = isBody ? pose.angleZ * HEAD_ROLL_MAX_RAD * 0.18 : pose.angleZ * HEAD_ROLL_MAX_RAD;
  const cosR = Math.cos(headRoll);
  const sinR = Math.sin(headRoll);

  // Depth-based 2.5D cylindrical shift
  const parallaxX = pose.angleX * HEAD_PARALLAX_X_SCALE * (0.45 + layer.depth * 0.95);
  const parallaxY = pose.angleY * HEAD_PARALLAX_Y_SCALE * (0.45 + layer.depth * 0.85);
  const bodyBobY = pose.breath * BREATH_AMP_Y * (isBody ? 0.65 : 1.0) + pose.hopY * (isBody ? 0.45 : 1.0);
  const bodySwayX = pose.sway * 0.005 * (isBody ? 0.35 : 1.0);

  // Slight horizontal foreshortening during yaw
  const yawCompressX = isBody ? 1 : 1 - Math.abs(pose.angleX) * 0.045;
  const pitchCompressY = isBody ? 1 : 1 - Math.abs(pose.angleY) * 0.032;

  // Eye gaze & blink parameters
  const eyeOpen = layer.eyeSide === "L" ? pose.eyeOpenL : layer.eyeSide === "R" ? pose.eyeOpenR : Math.min(pose.eyeOpenL, pose.eyeOpenR);
  const gazeMul = isHighlight ? 1 + HIGHLIGHT_EXTRA_PARALLAX : isIris ? 1 : 0;
  const gazeShiftX = pose.gazeX * GAZE_MAX_SHIFT_X * gazeMul;
  const gazeShiftY = pose.gazeY * GAZE_MAX_SHIFT_Y * gazeMul;

  // Ear rotation around root pivot
  const earPivotX = layer.pivot?.[0] ?? (rx + rw * 0.5);
  const earPivotY = layer.pivot?.[1] ?? (ry + rh * 0.75);
  const earAngle = isEarL ? pose.earL * 0.14 : isEarR ? pose.earR * 0.14 : 0;
  const cosEar = Math.cos(earAngle);
  const sinEar = Math.sin(earAngle);

  for (let i = 0; i < count; i += 1) {
    const idx = i * 2;
    let x = base[idx]!;
    let y = base[idx + 1]!;
    const u = uvs[idx]!;
    const v = uvs[idx + 1]!;

    // 1. Body breathing chest expansion
    if (isBody) {
      const upperFactor = 1 - v;
      y -= pose.breath * BREATH_AMP_Y * upperFactor * 1.1;
      x = hpX + (x - hpX) * (1 + pose.breath * BREATH_SHOULDER_SCALE * (1 - upperFactor * 0.4));
    }

    // 2. Ear spring rotation around root pivot
    if (isEarL || isEarR) {
      const dx = x - earPivotX;
      const dy = y - earPivotY;
      x = earPivotX + dx * cosEar - dy * sinEar;
      y = earPivotY + dx * sinEar + dy * cosEar;
    }

    // 3. Hair spring bend (quadratic flex from crown downward so roots stay pinned)
    if (isFrontHair) {
      const flex = v * v;
      x += pose.hairFrontX * 0.022 * flex;
      y += pose.hairFrontY * 0.014 * flex;
    } else if (isBackHair) {
      const flex = v * v;
      x += pose.hairBackX * 0.032 * flex;
      y += pose.hairBackY * 0.018 * flex;
    } else if (isAccessory) {
      x += pose.accessoryX * 0.016;
      y += pose.accessoryY * 0.014;
    }

    // 4. Eye gaze shift & blink lid closure
    if (isIris || isHighlight) {
      x += gazeShiftX;
      y += gazeShiftY;
    }
    if ((isSclera || isLashes) && eyeOpen < 0.995) {
      const closeAmt = 1 - eyeOpen;
      const eyeMidY = ry + rh * 0.62;
      if (isSclera) {
        // Compress sclera vertically toward lower lid so Stencil mask clips iris cleanly during blink
        y = eyeMidY + (y - eyeMidY) * Math.max(0.06, eyeOpen);
      } else if (isLashes) {
        // Upper lashes arc downward toward eyeMidY
        const lidMask = clamp01(1 - v * 1.25);
        y += closeAmt * rh * 0.52 * lidMask;
      }
    }

    // 5. 2.5D cylindrical head perspective + roll around headPivot
    let dx = (x - hpX) * yawCompressX;
    let dy = (y - hpY) * pitchCompressY;
    const rx2 = dx * cosR - dy * sinR;
    const ry2 = dx * sinR + dy * cosR;
    x = hpX + rx2 + parallaxX + bodySwayX + extraOffsetX;
    y = hpY + ry2 + parallaxY + bodyBobY + extraOffsetY;

    // 6. User framing scale & offset around canvas center (0.5, 0.5)
    x = 0.5 + (x - 0.5) * pose.scale + pose.offsetX;
    y = 0.5 + (y - 0.5) * pose.scale + pose.offsetY;

    out[idx] = Number.isFinite(x) ? x : base[idx]!;
    out[idx + 1] = Number.isFinite(y) ? y : base[idx + 1]!;
  }

  return out;
}
