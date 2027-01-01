/**
 * Pure deterministic 2.5D pose evaluation and per-vertex mesh deformation.
 * Drives spherical/trapezoid 2.5D head-turn perspective around the anatomical neck joint,
 * breathing, natural asymmetric blinking, per-eye wink & determined focus expressions,
 * ocular gaze tracking, lip-sync mouth morphing, and secondary hair/ear/accessory inertia.
 *
 * The vertex math in `deformLayerMeshVertices` mirrors the GPU Vertex Shader in
 * `webglRenderer.ts` 1:1 so property tests and Canvas2D fallback remain mathematically identical.
 */
import type { LiveAvatarExpressionId, LiveAvatarRigConfigV1 } from "@herdr-pocket/protocol";
import type { CompanionMood } from "../assistantAvatarStore";
import { isMianmian } from "./faceShaping";
import type { LayerMesh } from "./mesh";
import { stepLiveAvatarPhysics, type LiveAvatarPhysicsState } from "./physics";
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

// 2.5D spherical projection & perspective constants (shared conceptually with GPU vertex shader)
export const HEAD_YAW_ARC_RAD = 0.52;
export const HEAD_PITCH_ARC_RAD = 0.48;
export const HEAD_ARC_BASE_X = 0.036;
export const HEAD_ARC_DEPTH_X = 0.072;
export const HEAD_ARC_BASE_Y = 0.022;
export const HEAD_ARC_DEPTH_Y = 0.052;
export const HEAD_PERSP_FORESHORTEN_X = 0.26;
export const HEAD_PERSP_COMPRESS_X = 0.05;
export const HEAD_PERSP_TRAPEZOID_Y = 0.14;
export const HEAD_PERSP_PITCH_Y = 0.16;
export const HEAD_PERSP_COMPRESS_Y = 0.042;
export const HEAD_SPHERE_CURVE_Y = 0.12;
export const HEAD_PITCH_TAPER_X = 0.12;

export const HEAD_PARALLAX_X_SCALE = 0.044;
export const HEAD_PARALLAX_Y_SCALE = 0.032;
export const HEAD_ROLL_MAX_RAD = 0.145;
export const GAZE_MAX_SHIFT_X = 0.026;
export const GAZE_MAX_SHIFT_Y = 0.019;
export const HIGHLIGHT_EXTRA_PARALLAX = 0.18;
export const BREATH_AMP_Y = 0.009;
export const BREATH_SHOULDER_SCALE = 0.018;
export const HOP_AMP_Y = 0.032;
export const POSE_DIRTY_EPSILON = 1e-4;

export interface LiveAvatarEvaluatedPose {
  angleX: number; // -1..1
  angleY: number; // -1..1
  angleZ: number; // -1..1
  gazeX: number;  // -1..1
  gazeY: number;  // -1..1
  eyeOpenL: number; // 0..1
  eyeOpenR: number; // 0..1
  eyeSmileWeight: number; // 0..1 (max of L/R for legacy consumers)
  eyeSmileL: number; // 0..1
  eyeSmileR: number; // 0..1
  eyeClosedWeight: number; // 0..1 (max of L/R for legacy consumers)
  eyeClosedL: number; // 0..1
  eyeClosedR: number; // 0..1
  eyeStarryWeight: number; // 0..1
  eyeFocus: number; // 0..1 (determined upper lid + brow narrowing)
  starPulse: number; // 0..1 (twinkle shimmer phase)
  mouthOpen: number; // 0..1
  mouthKind: "closed" | "smile" | "open" | "o";
  mouthScaleX: number;
  mouthScaleY: number;
  mouthShiftY: number;
  breath: number; // -1..1
  sway: number;   // -1..1
  hopY: number;   // normalized canvas offset
  hairFrontX: number;
  hairFrontY: number;
  hairBackX: number;
  hairBackY: number;
  earL: number;
  earR: number;
  earPerk: number; // -1..1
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

/** Max L-infinity delta across all continuous pose channels for dirty-frame skipping. */
export function computeLiveAvatarPoseDelta(
  a: LiveAvatarEvaluatedPose | null,
  b: LiveAvatarEvaluatedPose,
): number {
  if (!a) return 1;
  if (a.mouthKind !== b.mouthKind) return 1;
  return Math.max(
    Math.abs(a.angleX - b.angleX),
    Math.abs(a.angleY - b.angleY),
    Math.abs(a.angleZ - b.angleZ),
    Math.abs(a.gazeX - b.gazeX),
    Math.abs(a.gazeY - b.gazeY),
    Math.abs(a.eyeOpenL - b.eyeOpenL),
    Math.abs(a.eyeOpenR - b.eyeOpenR),
    Math.abs(a.eyeSmileL - b.eyeSmileL),
    Math.abs(a.eyeSmileR - b.eyeSmileR),
    Math.abs(a.eyeClosedL - b.eyeClosedL),
    Math.abs(a.eyeClosedR - b.eyeClosedR),
    Math.abs(a.eyeStarryWeight - b.eyeStarryWeight),
    Math.abs(a.eyeFocus - b.eyeFocus),
    Math.abs(a.starPulse - b.starPulse),
    Math.abs(a.mouthOpen - b.mouthOpen),
    Math.abs(a.mouthScaleX - b.mouthScaleX),
    Math.abs(a.mouthScaleY - b.mouthScaleY),
    Math.abs(a.mouthShiftY - b.mouthShiftY),
    Math.abs(a.breath - b.breath),
    Math.abs(a.sway - b.sway),
    Math.abs(a.hopY - b.hopY),
    Math.abs(a.hairFrontX - b.hairFrontX),
    Math.abs(a.hairFrontY - b.hairFrontY),
    Math.abs(a.hairBackX - b.hairBackX),
    Math.abs(a.hairBackY - b.hairBackY),
    Math.abs(a.earL - b.earL),
    Math.abs(a.earR - b.earR),
    Math.abs(a.earPerk - b.earPerk),
    Math.abs(a.accessoryX - b.accessoryX),
    Math.abs(a.accessoryY - b.accessoryY),
    Math.abs(a.scale - b.scale),
    Math.abs(a.offsetX - b.offsetX),
    Math.abs(a.offsetY - b.offsetY),
  );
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

interface ExpressionBaseline {
  headX: number;
  headY: number;
  headZ: number;
  gazeX: number;
  gazeY: number;
  mouthOpen: number;
  mouthKind: "closed" | "smile" | "open" | "o";
  mouthScaleX: number;
  mouthScaleY: number;
  mouthShiftY: number;
  eyeSmileL: number;
  eyeSmileR: number;
  eyeStarry: number;
  eyeFocus: number;
  eyeOpenScaleL: number;
  eyeOpenScaleR: number;
  earPerk: number;
  moodHopY: number;
  scaleMul: number;
}

function resolveExpressionBaseline(
  mood: CompanionMood,
  defaultExpr: LiveAvatarExpressionId,
  elapsedSec: number,
  speaking: boolean,
  reducedMotion: boolean,
): ExpressionBaseline {
  const wanderX = reducedMotion ? 0 : Math.sin(elapsedSec * 0.42 * TWO_PI) * 0.22;
  const wanderY = reducedMotion ? 0 : Math.cos(elapsedSec * 0.31 * TWO_PI) * 0.12;
  const gentleSwayZ = reducedMotion ? 0 : Math.sin(elapsedSec * LIVE_SWAY_FREQ_HZ * TWO_PI) * 0.18;

  let headX = wanderX * 0.45;
  let headY = wanderY * 0.35;
  let headZ = gentleSwayZ;
  let gazeX = wanderX;
  let gazeY = wanderY;
  let mouthOpen = 0;
  let mouthKind: "closed" | "smile" | "open" | "o" = "closed";
  let mouthScaleX = 1.0;
  let mouthScaleY = 1.0;
  let mouthShiftY = 0;
  let eyeSmileL = 0;
  let eyeSmileR = 0;
  let eyeStarry = 0;
  let eyeFocus = 0;
  let eyeOpenScaleL = 1.0;
  let eyeOpenScaleR = 1.0;
  let earPerk = 0;
  let moodHopY = 0;
  let scaleMul = 1.0;

  // Apply defaultExpression first when in neutral idle mood
  if (mood === "idle") {
    if (defaultExpr === "happy") {
      headZ = 0.24 + (reducedMotion ? 0 : Math.sin(elapsedSec * 0.85 * TWO_PI) * 0.12);
      headY = -0.10 + wanderY * 0.2;
      eyeSmileL = 1.0;
      eyeSmileR = 1.0;
      mouthKind = "open";
      mouthOpen = 0.66;
      mouthScaleX = 1.04;
      mouthScaleY = 0.98;
      earPerk = 0.58;
      moodHopY = reducedMotion ? 0 : -Math.abs(Math.sin(elapsedSec * 1.15 * TWO_PI)) * 0.008;
    } else if (defaultExpr === "wink") {
      // Unmistakable playful one-eye wink: left eye curved smile arc, right eye bright open
      headX = 0.18 + wanderX * 0.22;
      headY = -0.06 + wanderY * 0.2;
      headZ = -0.32 + gentleSwayZ * 0.4;
      gazeX = 0.18 + wanderX * 0.4;
      gazeY = -0.05;
      eyeSmileL = 1.0;
      eyeSmileR = 0.0;
      eyeOpenScaleL = 0.0;
      eyeOpenScaleR = 1.0;
      mouthKind = "open";
      mouthOpen = 0.42;
      mouthScaleX = 0.92;
      mouthScaleY = 0.76;
      earPerk = 0.45;
    } else if (defaultExpr === "starry") {
      headX = -0.08 + wanderX * 0.3;
      headY = -0.22 + wanderY * 0.2;
      headZ = 0.18 + gentleSwayZ * 0.5;
      gazeY = -0.18;
      eyeStarry = 1.0;
      mouthKind = "open";
      mouthOpen = 0.52;
      mouthScaleX = 0.88;
      mouthScaleY = 0.92;
      earPerk = 0.76;
      moodHopY = reducedMotion ? 0 : -Math.abs(Math.sin(elapsedSec * 1.35 * TWO_PI)) * 0.006;
    } else if (defaultExpr === "focused") {
      // Determined narrowed eyes + angled brow + compact serious petite lip line + attentive chin tuck
      headX = -0.12 + wanderX * 0.14;
      headY = 0.18 + wanderY * 0.12;
      headZ = -0.08 + gentleSwayZ * 0.22;
      gazeX = wanderX * 0.32;
      gazeY = -0.08;
      eyeFocus = 1.0;
      eyeOpenScaleL = 0.76;
      eyeOpenScaleR = 0.76;
      mouthKind = "closed";
      mouthOpen = 0;
      mouthScaleX = 0.64;
      mouthScaleY = 0.34;
      mouthShiftY = 0.005;
      earPerk = -0.36;
      scaleMul = 1.028;
    }
  } else if (mood === "happy" || mood === "greeting") {
    headZ = 0.28 + (reducedMotion ? 0 : Math.sin(elapsedSec * 0.95 * TWO_PI) * 0.15);
    headY = -0.14;
    eyeSmileL = 1.0;
    eyeSmileR = 1.0;
    mouthKind = "open";
    mouthOpen = 0.72;
    mouthScaleX = 1.08;
    mouthScaleY = 1.04;
    earPerk = 0.72;
    moodHopY = reducedMotion ? 0 : -Math.abs(Math.sin(elapsedSec * 1.3 * TWO_PI)) * 0.011;
  } else if (mood === "thinking" || mood === "searching" || mood === "coding") {
    headX = -0.36 + (reducedMotion ? 0 : Math.sin(elapsedSec * 0.52 * TWO_PI) * 0.22);
    headY = -0.28 + (reducedMotion ? 0 : Math.cos(elapsedSec * 0.38 * TWO_PI) * 0.12);
    headZ = -0.34;
    gazeX = 0.58 + (reducedMotion ? 0 : Math.sin(elapsedSec * 0.62 * TWO_PI) * 0.26);
    gazeY = -0.56;
    eyeFocus = 0.56;
    eyeOpenScaleL = 0.86;
    eyeOpenScaleR = 0.86;
    mouthKind = "o";
    mouthOpen = 0.32 + (reducedMotion ? 0 : Math.sin(elapsedSec * 1.4 * TWO_PI) * 0.1);
    mouthScaleX = 0.78;
    mouthScaleY = 0.80;
    earPerk = -0.24;
  } else if (mood === "listening" || mood === "curious" || mood === "schedule" || mood === "telemetry") {
    headX = 0.22 + wanderX * 0.25;
    headY = 0.08 + wanderY * 0.2;
    headZ = -0.38 + gentleSwayZ * 0.4;
    gazeX = 0.20;
    gazeY = 0.04;
    mouthKind = "smile";
    mouthOpen = 0.18;
    mouthScaleX = 1.08;
    mouthScaleY = 1.12;
    earPerk = 0.75;
  } else if (mood === "alert") {
    headX = 0.12;
    headY = -0.24;
    headZ = 0.22 + (reducedMotion ? 0 : Math.sin(elapsedSec * 2.4 * TWO_PI) * 0.12);
    gazeY = -0.16;
    eyeStarry = 0.92;
    mouthKind = "o";
    mouthOpen = 0.58;
    mouthScaleX = 1.06;
    mouthScaleY = 1.10;
    earPerk = 0.92;
    // Rhythmic chime hop during alert preview
    moodHopY = reducedMotion ? 0 : -Math.pow(Math.max(0, Math.sin(elapsedSec * 1.65 * TWO_PI)), 4) * 0.024;
  } else if (mood === "sleepy") {
    headZ = 0.35;
    headY = 0.32;
    eyeOpenScaleL = 0.30;
    eyeOpenScaleR = 0.30;
    mouthKind = "closed";
    mouthOpen = 0;
    earPerk = -0.55;
  }

  if (speaking) {
    if (reducedMotion) {
      mouthOpen = 0.52;
      mouthKind = "o";
      mouthScaleX = 0.98;
      mouthScaleY = 1.0;
    } else {
      const syllable =
        0.44 +
        0.34 * Math.sin(elapsedSec * 4.2 * TWO_PI) +
        0.22 * Math.sin(elapsedSec * 6.9 * TWO_PI + 0.9);
      mouthOpen = clamp01(syllable);
      mouthKind = mouthOpen > 0.62 ? "open" : mouthOpen > 0.28 ? "o" : "smile";
      mouthScaleX = 0.92 + mouthOpen * 0.18;
      mouthScaleY = 0.72 + mouthOpen * 0.52;
      // Subtle conversational nod synced with speech cadence
      headY += Math.sin(elapsedSec * 2.1 * TWO_PI) * 0.08;
      headZ += Math.sin(elapsedSec * 1.05 * TWO_PI) * 0.06;
    }
  }

  return {
    headX,
    headY,
    headZ,
    gazeX,
    gazeY,
    mouthOpen,
    mouthKind,
    mouthScaleX,
    mouthScaleY,
    mouthShiftY,
    eyeSmileL,
    eyeSmileR,
    eyeStarry,
    eyeFocus,
    eyeOpenScaleL,
    eyeOpenScaleR,
    earPerk,
    moodHopY,
    scaleMul,
  };
}

export function evaluateLiveAvatarPose(input: EvaluateLiveAvatarPoseInput): LiveAvatarEvaluatedPose {
  const { rig, physics, mood, elapsedSec, dtSec, pointerX, pointerY, pointerActive, reducedMotion } = input;
  // The single painted portrait has a fixed camera. Follow with eyes only;
  // head turns are explicit studio gestures, never an automatic idle drift.
  const portrait = isMianmian(rig);
  const watch = !reducedMotion && rig.motion.pointerFollow && pointerActive;
  const overrides = portrait ? { angleX: 0, angleY: 0, angleZ: 0, gazeX: watch ? pointerX : 0,
    gazeY: watch ? pointerY : 0, ...input.overrides } : input.overrides;
  const speaking = Boolean(input.speaking);
  const t = Number.isFinite(elapsedSec) ? Math.max(0, elapsedSec) : 0;
  const baseScale = Number.isFinite(rig.appearance.scale) ? (rig.appearance.scale as number) : 1;
  const offsetX = Number.isFinite(rig.appearance.offsetX) ? (rig.appearance.offsetX as number) : 0;
  const offsetY = Number.isFinite(rig.appearance.offsetY) ? (rig.appearance.offsetY as number) : 0;

  const base = resolveExpressionBaseline(
    mood,
    rig.appearance.defaultExpression,
    t,
    speaking,
    Boolean(reducedMotion),
  );

  // Keep the familiar open smile in her resting pose, not during speech or a mood override.
  if (portrait && mood === "idle" && rig.appearance.defaultExpression === "idle" && !speaking) {
    base.mouthKind = "open";
    base.mouthOpen = 0.6;
  }

  if (reducedMotion) {
    const manualMouth = overrides?.mouthOpen;
    const finalMouthOpen = clamp01(manualMouth ?? base.mouthOpen);
    const mouthKind =
      manualMouth !== undefined
        ? finalMouthOpen > 0.58
          ? "open"
          : finalMouthOpen > 0.24
            ? "o"
            : finalMouthOpen > 0.08
              ? "smile"
              : "closed"
        : base.mouthKind;
    const eyeOpenL = clamp01(base.eyeOpenScaleL);
    const eyeOpenR = clamp01(base.eyeOpenScaleR);
    const eyeClosedL = base.eyeSmileL > 0.5 ? 0 : clamp01(1 - eyeOpenL * 1.15);
    const eyeClosedR = base.eyeSmileR > 0.5 ? 0 : clamp01(1 - eyeOpenR * 1.15);

    return {
      angleX: clampUnit(overrides?.angleX ?? base.headX),
      angleY: clampUnit(overrides?.angleY ?? base.headY),
      angleZ: clampUnit(overrides?.angleZ ?? base.headZ),
      gazeX: clampUnit(overrides?.gazeX ?? base.gazeX),
      gazeY: clampUnit(overrides?.gazeY ?? base.gazeY),
      eyeOpenL,
      eyeOpenR,
      eyeSmileWeight: Math.max(base.eyeSmileL, base.eyeSmileR),
      eyeSmileL: base.eyeSmileL,
      eyeSmileR: base.eyeSmileR,
      eyeClosedWeight: Math.max(eyeClosedL, eyeClosedR),
      eyeClosedL,
      eyeClosedR,
      eyeStarryWeight: base.eyeStarry,
      eyeFocus: base.eyeFocus,
      starPulse: base.eyeStarry > 0.01 ? 0.85 : 0,
      mouthOpen: finalMouthOpen,
      mouthKind,
      mouthScaleX: manualMouth !== undefined ? 0.94 + finalMouthOpen * 0.14 : base.mouthScaleX,
      mouthScaleY: manualMouth !== undefined ? 0.78 + finalMouthOpen * 0.42 : base.mouthScaleY,
      mouthShiftY: manualMouth !== undefined ? 0 : base.mouthShiftY,
      breath: 0,
      sway: 0,
      hopY: 0,
      hairFrontX: 0,
      hairFrontY: 0,
      hairBackX: 0,
      hairBackY: 0,
      earL: 0,
      earR: 0,
      earPerk: base.earPerk,
      accessoryX: 0,
      accessoryY: 0,
      scale: baseScale * base.scaleMul,
      offsetX,
      offsetY,
    };
  }

  const follow = rig.motion.pointerFollow && pointerActive;
  const px = clampUnit(pointerX);
  const py = clampUnit(pointerY);

  const targetHeadX = clampUnit(
    overrides?.angleX !== undefined ? overrides.angleX : follow ? px * 0.82 + base.headX * 0.25 : base.headX,
  );
  const targetHeadY = clampUnit(
    overrides?.angleY !== undefined ? overrides.angleY : follow ? py * 0.68 + base.headY * 0.25 : base.headY,
  );
  const targetHeadZ = clampUnit(
    overrides?.angleZ !== undefined ? overrides.angleZ : follow ? px * 0.36 + base.headZ * 0.45 : base.headZ,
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
  const sway = !portrait && rig.motion.autoBreath ? Math.sin(t * LIVE_SWAY_FREQ_HZ * TWO_PI + 0.5) : 0;
  const blink = rig.motion.autoBlink ? evaluateLiveBlink(t) : 1;

  const eyeOpenL = clamp01(base.eyeOpenScaleL * blink);
  const eyeOpenR = clamp01(base.eyeOpenScaleR * blink);

  const eyeSmileL = base.eyeSmileL;
  const eyeSmileR = base.eyeSmileR;
  const eyeClosedL = eyeSmileL > 0.5 ? 0 : clamp01(1 - eyeOpenL * 1.15);
  const eyeClosedR = eyeSmileR > 0.5 ? 0 : clamp01(1 - eyeOpenR * 1.15);
  const eyeStarryWeight = base.eyeStarry;
  const starPulse = eyeStarryWeight > 0.01 ? 0.5 + 0.5 * Math.sin(t * 7.2) : 0;

  const finalMouthOpen = portrait && !speaking ? targetMouthOpen : clamp01(physics.mouthOpen.value);
  let mouthKind = base.mouthKind;
  let mouthScaleX = base.mouthScaleX;
  let mouthScaleY = base.mouthScaleY;
  let mouthShiftY = base.mouthShiftY;
  if (overrides?.mouthOpen !== undefined) {
    mouthKind =
      finalMouthOpen > 0.58
        ? "open"
        : finalMouthOpen > 0.24
          ? "o"
          : finalMouthOpen > 0.08
            ? "smile"
            : "closed";
    mouthScaleX = 0.92 + finalMouthOpen * 0.16;
    mouthScaleY = 0.76 + finalMouthOpen * 0.44;
    mouthShiftY = 0;
  }

  return {
    angleX: physics.headX.value,
    angleY: physics.headY.value,
    angleZ: physics.headZ.value,
    gazeX: physics.gazeX.value,
    gazeY: physics.gazeY.value,
    eyeOpenL,
    eyeOpenR,
    eyeSmileWeight: Math.max(eyeSmileL, eyeSmileR),
    eyeSmileL,
    eyeSmileR,
    eyeClosedWeight: Math.max(eyeClosedL, eyeClosedR),
    eyeClosedL,
    eyeClosedR,
    eyeStarryWeight,
    eyeFocus: base.eyeFocus,
    starPulse,
    mouthOpen: finalMouthOpen,
    mouthKind,
    mouthScaleX,
    mouthScaleY,
    mouthShiftY,
    breath,
    sway,
    hopY: physics.hopY.value * HOP_AMP_Y + base.moodHopY,
    hairFrontX: physics.hairFrontX.value,
    hairFrontY: physics.hairFrontY.value,
    hairBackX: physics.hairBackX.value,
    hairBackY: physics.hairBackY.value,
    earL: physics.earL.value,
    earR: physics.earR.value,
    earPerk: base.earPerk,
    accessoryX: physics.accessoryX.value,
    accessoryY: physics.accessoryY.value,
    scale: baseScale * base.scaleMul,
    offsetX,
    offsetY,
  };
}

/**
 * Computes deformed 2D canvas positions (in 0..1 space) into `out` (same length as `mesh.basePositions`).
 * Exact CPU reference implementation matching the GPU Vertex Shader in `webglRenderer.ts`.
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
  const isAccessory = layer.role === "accessory" || layer.role === "ribbon";
  const isStarry = layer.role === "eye_starry";
  const isIris = layer.role === "eye_l_iris" || layer.role === "eye_r_iris" || isStarry;
  const isHighlight = layer.role === "eye_l_highlight" || layer.role === "eye_r_highlight";
  const isSclera = layer.role === "eye_l_sclera" || layer.role === "eye_r_sclera";
  const isLashes = layer.role === "eye_l_lashes" || layer.role === "eye_r_lashes";
  const isMouth =
    layer.role === "mouth_closed" ||
    layer.role === "mouth_smile" ||
    layer.role === "mouth_open" ||
    layer.role === "mouth_o";

  const yaw = pose.angleX;
  const pitch = pose.angleY;
  const headRoll = isBody ? pose.angleZ * HEAD_ROLL_MAX_RAD * 0.12 : pose.angleZ * HEAD_ROLL_MAX_RAD;
  const cosR = Math.cos(headRoll);
  const sinR = Math.sin(headRoll);

  // True 2.5D spherical arc projection (depth-coupled)
  const arcShiftX = isBody
    ? 0
    : Math.sin(yaw * HEAD_YAW_ARC_RAD) * (HEAD_ARC_BASE_X + layer.depth * HEAD_ARC_DEPTH_X);
  const arcShiftY = isBody
    ? 0
    : Math.sin(pitch * HEAD_PITCH_ARC_RAD) * (HEAD_ARC_BASE_Y + layer.depth * HEAD_ARC_DEPTH_Y);

  const bodyBobY = pose.breath * BREATH_AMP_Y * (isBody ? 0.65 : 1.0) + pose.hopY * (isBody ? 0.45 : 1.0);
  const bodySwayX = pose.sway * 0.005 * (isBody ? 0.3 : 1.0);

  // Eye gaze & blink & focus parameters
  const eyeOpen =
    layer.eyeSide === "L"
      ? pose.eyeOpenL
      : layer.eyeSide === "R"
        ? pose.eyeOpenR
        : Math.min(pose.eyeOpenL, pose.eyeOpenR);
  const gazeMul = isHighlight ? 1 + HIGHLIGHT_EXTRA_PARALLAX : isIris ? 1 : 0;
  const gazeShiftX = pose.gazeX * GAZE_MAX_SHIFT_X * gazeMul;
  const gazeShiftY = pose.gazeY * GAZE_MAX_SHIFT_Y * gazeMul;
  const eyeSideSign = layer.eyeSide === "L" ? -1 : layer.eyeSide === "R" ? 1 : 0;

  // Ear spring rotation around root pivot + perk swivel
  const earPivotX = layer.pivot?.[0] ?? (rx + rw * 0.5);
  const earPivotY = layer.pivot?.[1] ?? (ry + rh * 0.75);
  const earAngle = isEarL
    ? pose.earL * 0.16 - pose.earPerk * 0.095
    : isEarR
      ? pose.earR * 0.16 + pose.earPerk * 0.095
      : 0;
  const cosEar = Math.cos(earAngle);
  const sinEar = Math.sin(earAngle);

  const centerX = rx + rw * 0.5;
  const centerY = ry + rh * 0.5;
  const starScale = isStarry ? 1.0 + 0.16 * pose.starPulse : 1.0;

  for (let i = 0; i < count; i += 1) {
    const idx = i * 2;
    let x = base[idx]!;
    let y = base[idx + 1]!;
    const u = uvs[idx]!;
    const v = uvs[idx + 1]!;

    // 1. Body breathing chest expansion + grounded shoulders (upper neck tracks headPivot smoothly)
    if (isBody) {
      const upper = 1 - v;
      const neckTrack = clamp01((0.34 - v) / 0.34);
      y -= pose.breath * BREATH_AMP_Y * upper * 0.95;
      x = hpX + (x - hpX) * (1 + pose.breath * BREATH_SHOULDER_SCALE * (0.4 + 0.6 * upper));
      x += yaw * 0.011 * neckTrack * neckTrack;
      y += pitch * 0.006 * neckTrack;
    }

    // 2. Ear spring rotation around root pivot
    if (isEarL || isEarR) {
      const dx = x - earPivotX;
      const dy = y - earPivotY;
      x = earPivotX + dx * cosEar - dy * sinEar;
      y = earPivotY + dx * sinEar + dy * cosEar;
    }

    // 3. Hair spring flow (quadratic flex from crown downward so roots stay pinned)
    if (isFrontHair) {
      const flex = v * v;
      x += pose.hairFrontX * 0.025 * flex;
      y += pose.hairFrontY * 0.015 * flex;
    } else if (isBackHair) {
      const flex = v * v;
      x += pose.hairBackX * 0.036 * flex;
      y += pose.hairBackY * 0.020 * flex;
    } else if (isAccessory) {
      x += pose.accessoryX * 0.018;
      y += pose.accessoryY * 0.015;
    }

    // 4. Eye gaze, starry pulse, focused iris sharpening & blink/focus lid deformation
    if (isIris || isHighlight) {
      if (isStarry) {
        // Pulse each eye's star independently around its own half-center (u<0.5 vs u>=0.5)
        const halfCenterX = rx + rw * (u < 0.5 ? 0.25 : 0.75);
        x = halfCenterX + (x - halfCenterX) * starScale;
        y = centerY + (y - centerY) * starScale;
      } else if (pose.eyeFocus > 0.01) {
        const sharp = 1 - pose.eyeFocus * 0.065;
        x = centerX + (x - centerX) * sharp;
        y = centerY + (y - centerY) * sharp;
      }
      x += gazeShiftX;
      y += gazeShiftY;
    }
    if (isSclera) {
      const effectiveOpen = Math.max(0.06, eyeOpen);
      const eyeMidY = ry + rh * 0.62;
      if (effectiveOpen < 0.995) {
        y = eyeMidY + (y - eyeMidY) * effectiveOpen;
      }
      if (pose.eyeFocus > 0.01) {
        // Gently lower top of sclera for sharp focused almond gaze
        const topMask = clamp01(1 - v * 1.45);
        y += pose.eyeFocus * rh * 0.22 * topMask;
      }
    } else if (isLashes) {
      const lidMask = clamp01(1 - v * 1.25);
      if (eyeOpen < 0.995) {
        y += (1 - eyeOpen) * rh * 0.52 * lidMask;
      }
      if (pose.eyeFocus > 0.01) {
        // Lower upper eyelid + angle inner brow slightly inward for unmistakable determined gaze
        const innerFactor = eyeSideSign < 0 ? u : 1 - u; // 1 near nose bridge, 0 at outer corner
        const browMask = clamp01(1 - v * 1.35);
        y += pose.eyeFocus * rh * (0.14 + 0.14 * innerFactor) * browMask;
      }
    }

    // 5. Mouth expression morph (compact focused lip line / expressive open smile / lip-sync bounce)
    if (isMouth) {
      x = centerX + (x - centerX) * pose.mouthScaleX;
      y = centerY + (y - centerY) * pose.mouthScaleY + pose.mouthShiftY;
    }

    // 6. True 2.5D spherical/trapezoid perspective + roll around anatomical headPivot
    let hx = x - hpX;
    let hy = y - hpY;
    if (!isBody) {
      // Far cheek compresses, near cheek expands; pitch tapers forehead/jaw softly
      const perspX =
        (1 - Math.abs(yaw) * HEAD_PERSP_COMPRESS_X - hx * yaw * HEAD_PERSP_FORESHORTEN_X) *
        (1 - hy * pitch * HEAD_PITCH_TAPER_X);
      const perspY =
        1 -
        Math.abs(pitch) * HEAD_PERSP_COMPRESS_Y -
        hx * yaw * HEAD_PERSP_TRAPEZOID_Y -
        hy * pitch * HEAD_PERSP_PITCH_Y;
      const curveY = hx * hx * pitch * HEAD_SPHERE_CURVE_Y;
      hx = hx * perspX;
      hy = hy * perspY + curveY;
    }
    const rx2 = hx * cosR - hy * sinR;
    const ry2 = hx * sinR + hy * cosR;
    x = hpX + rx2 + arcShiftX + bodySwayX + extraOffsetX;
    y = hpY + ry2 + arcShiftY + bodyBobY + extraOffsetY;

    // 7. User framing scale & offset around canvas center (0.5, 0.5)
    x = 0.5 + (x - 0.5) * pose.scale + pose.offsetX;
    y = 0.5 + (y - 0.5) * pose.scale + pose.offsetY;

    out[idx] = Number.isFinite(x) ? x : base[idx]!;
    out[idx + 1] = Number.isFinite(y) ? y : base[idx + 1]!;
  }

  return out;
}
