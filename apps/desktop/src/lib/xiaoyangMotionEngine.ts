import type { CompanionMood } from "./assistantAvatarStore";

/** Internal fixed integration step for semi-implicit Euler spring physics (120 Hz). */
export const SPRING_FIXED_DT_SEC = 1 / 120;
/** Upper bound on any single frame delta so background-tab resumes never overshoot. */
export const SPRING_MAX_FRAME_DT_SEC = 1 / 30;
/** Position and velocity thresholds used to consider a spring settled. */
export const SPRING_SETTLE_POS_EPS = 0.002;
export const SPRING_SETTLE_VEL_EPS = 0.004;
/** Spherical projection radius (viewBox units) for pseudo-3D glancing eyes. */
export const EYE_SPHERE_RADIUS = 11.5;

/** Asymmetric clip-driven blink cadence constants (seconds). */
export const BLINK_PERIOD_SEC = 4.2;
export const BLINK_CLOSE_SEC = 0.068;
export const BLINK_HOLD_SEC = 0.022;
export const BLINK_OPEN_SEC = 0.118;
export const DOUBLE_BLINK_OFFSET_SEC = 0.27;
export const DOUBLE_BLINK_EVERY_N_CYCLES = 3;

export type XiaoyangEyeStyle = "round" | "happy-arc" | "focused" | "wide" | "sleepy";
export type XiaoyangMouthStyle = "smile" | "open-happy" | "oh" | "thought" | "alert" | "sleepy";
export type XiaoyangOrnamentKind =
  | "none"
  | "wave"
  | "sparkles"
  | "question"
  | "listen"
  | "thought"
  | "search"
  | "code"
  | "clock"
  | "pulse"
  | "alert"
  | "zzz";

export interface Spring1D {
  value: number;
  velocity: number;
}

export interface XiaoyangPosePreset {
  headTiltDeg: number;
  headBobAmp: number;
  headBobFreqHz: number;
  headLiftPx: number;
  earLBaseDeg: number;
  earRBaseDeg: number;
  earWagAmpDeg: number;
  earWagFreqHz: number;
  gazeYawBaseDeg: number;
  gazeYawAmpDeg: number;
  gazeYawFreqHz: number;
  gazePitchBaseDeg: number;
  gazePitchAmpDeg: number;
  eyeScaleY: number;
  eyeStyle: XiaoyangEyeStyle;
  mouthStyle: XiaoyangMouthStyle;
  cheekBlush: number;
  ornament: XiaoyangOrnamentKind;
  stiffness: number;
  damping: number;
}

export const XIAOYANG_MOOD_PRESETS: Readonly<Record<CompanionMood, XiaoyangPosePreset>> = {
  idle: {
    headTiltDeg: 0,
    headBobAmp: 1.15,
    headBobFreqHz: 0.34,
    headLiftPx: 0,
    earLBaseDeg: 0,
    earRBaseDeg: 0,
    earWagAmpDeg: 2.2,
    earWagFreqHz: 0.42,
    gazeYawBaseDeg: 0,
    gazeYawAmpDeg: 7.5,
    gazeYawFreqHz: 0.19,
    gazePitchBaseDeg: 0,
    gazePitchAmpDeg: 2.2,
    eyeScaleY: 1,
    eyeStyle: "round",
    mouthStyle: "smile",
    cheekBlush: 0.25,
    ornament: "none",
    stiffness: 170,
    damping: 20,
  },
  greeting: {
    headTiltDeg: -6.5,
    headBobAmp: 2.1,
    headBobFreqHz: 0.92,
    headLiftPx: -1.4,
    earLBaseDeg: -10,
    earRBaseDeg: 11,
    earWagAmpDeg: 7.5,
    earWagFreqHz: 1.55,
    gazeYawBaseDeg: 3,
    gazeYawAmpDeg: 4,
    gazeYawFreqHz: 0.45,
    gazePitchBaseDeg: -3,
    gazePitchAmpDeg: 2,
    eyeScaleY: 1,
    eyeStyle: "happy-arc",
    mouthStyle: "open-happy",
    cheekBlush: 0.85,
    ornament: "wave",
    stiffness: 240,
    damping: 18,
  },
  happy: {
    headTiltDeg: 4.5,
    headBobAmp: 2.4,
    headBobFreqHz: 1.05,
    headLiftPx: -1.8,
    earLBaseDeg: -12,
    earRBaseDeg: 12,
    earWagAmpDeg: 8.5,
    earWagFreqHz: 1.8,
    gazeYawBaseDeg: 0,
    gazeYawAmpDeg: 5,
    gazeYawFreqHz: 0.5,
    gazePitchBaseDeg: -4,
    gazePitchAmpDeg: 2.5,
    eyeScaleY: 1.02,
    eyeStyle: "happy-arc",
    mouthStyle: "open-happy",
    cheekBlush: 0.9,
    ornament: "sparkles",
    stiffness: 260,
    damping: 17,
  },
  curious: {
    headTiltDeg: 9.5,
    headBobAmp: 1.25,
    headBobFreqHz: 0.52,
    headLiftPx: -0.6,
    earLBaseDeg: -13,
    earRBaseDeg: 5,
    earWagAmpDeg: 4.2,
    earWagFreqHz: 0.72,
    gazeYawBaseDeg: 9,
    gazeYawAmpDeg: 5.5,
    gazeYawFreqHz: 0.36,
    gazePitchBaseDeg: -6,
    gazePitchAmpDeg: 3,
    eyeScaleY: 1.08,
    eyeStyle: "wide",
    mouthStyle: "oh",
    cheekBlush: 0.35,
    ornament: "question",
    stiffness: 220,
    damping: 19,
  },
  listening: {
    headTiltDeg: -5.2,
    headBobAmp: 0.95,
    headBobFreqHz: 0.48,
    headLiftPx: -0.8,
    earLBaseDeg: -9,
    earRBaseDeg: 9,
    earWagAmpDeg: 3.4,
    earWagFreqHz: 0.65,
    gazeYawBaseDeg: -2,
    gazeYawAmpDeg: 4.5,
    gazeYawFreqHz: 0.3,
    gazePitchBaseDeg: 4.5,
    gazePitchAmpDeg: 1.8,
    eyeScaleY: 1.06,
    eyeStyle: "round",
    mouthStyle: "smile",
    cheekBlush: 0.45,
    ornament: "listen",
    stiffness: 210,
    damping: 20,
  },
  thinking: {
    headTiltDeg: -4.2,
    headBobAmp: 1.5,
    headBobFreqHz: 0.62,
    headLiftPx: -0.9,
    earLBaseDeg: -5,
    earRBaseDeg: 8,
    earWagAmpDeg: 4.8,
    earWagFreqHz: 0.85,
    gazeYawBaseDeg: -4,
    gazeYawAmpDeg: 13.5,
    gazeYawFreqHz: 0.46,
    gazePitchBaseDeg: -7.5,
    gazePitchAmpDeg: 3.2,
    eyeScaleY: 0.88,
    eyeStyle: "focused",
    mouthStyle: "thought",
    cheekBlush: 0.2,
    ornament: "thought",
    stiffness: 190,
    damping: 19,
  },
  searching: {
    headTiltDeg: 3.2,
    headBobAmp: 1.35,
    headBobFreqHz: 0.78,
    headLiftPx: -0.7,
    earLBaseDeg: -8,
    earRBaseDeg: 8,
    earWagAmpDeg: 5.5,
    earWagFreqHz: 1.15,
    gazeYawBaseDeg: 0,
    gazeYawAmpDeg: 15.5,
    gazeYawFreqHz: 0.82,
    gazePitchBaseDeg: -1.5,
    gazePitchAmpDeg: 3.5,
    eyeScaleY: 0.94,
    eyeStyle: "focused",
    mouthStyle: "oh",
    cheekBlush: 0.2,
    ornament: "search",
    stiffness: 230,
    damping: 20,
  },
  coding: {
    headTiltDeg: -2.5,
    headBobAmp: 0.9,
    headBobFreqHz: 0.85,
    headLiftPx: -0.4,
    earLBaseDeg: -7,
    earRBaseDeg: 7,
    earWagAmpDeg: 3.6,
    earWagFreqHz: 1.1,
    gazeYawBaseDeg: 0,
    gazeYawAmpDeg: 11,
    gazeYawFreqHz: 0.95,
    gazePitchBaseDeg: 3.5,
    gazePitchAmpDeg: 1.5,
    eyeScaleY: 0.86,
    eyeStyle: "focused",
    mouthStyle: "thought",
    cheekBlush: 0.15,
    ornament: "code",
    stiffness: 225,
    damping: 21,
  },
  schedule: {
    headTiltDeg: 2.8,
    headBobAmp: 1.05,
    headBobFreqHz: 0.44,
    headLiftPx: -0.4,
    earLBaseDeg: -6,
    earRBaseDeg: 6,
    earWagAmpDeg: 2.8,
    earWagFreqHz: 0.56,
    gazeYawBaseDeg: 4,
    gazeYawAmpDeg: 6,
    gazeYawFreqHz: 0.28,
    gazePitchBaseDeg: -2,
    gazePitchAmpDeg: 2,
    eyeScaleY: 1,
    eyeStyle: "round",
    mouthStyle: "smile",
    cheekBlush: 0.35,
    ornament: "clock",
    stiffness: 195,
    damping: 20,
  },
  telemetry: {
    headTiltDeg: -1.5,
    headBobAmp: 0.9,
    headBobFreqHz: 0.65,
    headLiftPx: -0.3,
    earLBaseDeg: -8,
    earRBaseDeg: 8,
    earWagAmpDeg: 3.2,
    earWagFreqHz: 0.88,
    gazeYawBaseDeg: 0,
    gazeYawAmpDeg: 12,
    gazeYawFreqHz: 0.58,
    gazePitchBaseDeg: 0,
    gazePitchAmpDeg: 1.8,
    eyeScaleY: 0.92,
    eyeStyle: "focused",
    mouthStyle: "smile",
    cheekBlush: 0.15,
    ornament: "pulse",
    stiffness: 215,
    damping: 21,
  },
  alert: {
    headTiltDeg: -3.5,
    headBobAmp: 1.9,
    headBobFreqHz: 1.25,
    headLiftPx: -1.5,
    earLBaseDeg: -15,
    earRBaseDeg: 15,
    earWagAmpDeg: 6.5,
    earWagFreqHz: 1.95,
    gazeYawBaseDeg: 0,
    gazeYawAmpDeg: 4,
    gazeYawFreqHz: 0.8,
    gazePitchBaseDeg: -2,
    gazePitchAmpDeg: 1.5,
    eyeScaleY: 1.12,
    eyeStyle: "wide",
    mouthStyle: "alert",
    cheekBlush: 0.15,
    ornament: "alert",
    stiffness: 280,
    damping: 18,
  },
  sleepy: {
    headTiltDeg: 7.5,
    headBobAmp: 1.55,
    headBobFreqHz: 0.22,
    headLiftPx: 1.2,
    earLBaseDeg: 12,
    earRBaseDeg: -12,
    earWagAmpDeg: 1.5,
    earWagFreqHz: 0.22,
    gazeYawBaseDeg: 2,
    gazeYawAmpDeg: 2,
    gazeYawFreqHz: 0.12,
    gazePitchBaseDeg: 6.5,
    gazePitchAmpDeg: 1,
    eyeScaleY: 0.45,
    eyeStyle: "sleepy",
    mouthStyle: "sleepy",
    cheekBlush: 0.35,
    ornament: "zzz",
    stiffness: 110,
    damping: 18,
  },
};

export interface XiaoyangSpringRig {
  headY: Spring1D;
  headTilt: Spring1D;
  earL: Spring1D;
  earR: Spring1D;
  gazeYaw: Spring1D;
  gazePitch: Spring1D;
  eyeOpen: Spring1D;
  ornamentFloat: Spring1D;
}

export interface XiaoyangFramePose {
  headTranslateY: number;
  headRotateDeg: number;
  woolScaleX: number;
  woolScaleY: number;
  earLRotateDeg: number;
  earRRotateDeg: number;
  eyeOffsetX: number;
  eyeOffsetY: number;
  eyeScaleX: number;
  eyeScaleY: number;
  blinkScaleY: number;
  ornamentTranslateY: number;
  ornamentRotateDeg: number;
  eyeStyle: XiaoyangEyeStyle;
  mouthStyle: XiaoyangMouthStyle;
  cheekBlush: number;
  ornament: XiaoyangOrnamentKind;
}

export function createXiaoyangRig(initialMood: CompanionMood = "idle"): XiaoyangSpringRig {
  const p = XIAOYANG_MOOD_PRESETS[initialMood] ?? XIAOYANG_MOOD_PRESETS.idle;
  return {
    headY: { value: p.headLiftPx, velocity: 0 },
    headTilt: { value: p.headTiltDeg, velocity: 0 },
    earL: { value: p.earLBaseDeg, velocity: 0 },
    earR: { value: p.earRBaseDeg, velocity: 0 },
    gazeYaw: { value: p.gazeYawBaseDeg, velocity: 0 },
    gazePitch: { value: p.gazePitchBaseDeg, velocity: 0 },
    eyeOpen: { value: p.eyeScaleY, velocity: 0 },
    ornamentFloat: { value: 0, velocity: 0 },
  };
}

/**
 * Adds a crisp mood-change spring impulse so switching moods feels bouncy and alive
 * instead of teleporting instantaneously.
 */
export function impulseXiaoyangMoodShift(rig: XiaoyangSpringRig, mood: CompanionMood): void {
  const energy =
    mood === "happy" || mood === "greeting" || mood === "alert"
      ? 1.35
      : mood === "sleepy"
        ? 0.45
        : 0.9;
  rig.headY.velocity -= 18 * energy;
  rig.earL.velocity -= 65 * energy;
  rig.earR.velocity += 65 * energy;
}

/**
 * Semi-implicit Euler 1D damped harmonic oscillator integrated in bounded sub-steps.
 * Guaranteed stable and finite across variable display refresh rates and tab pauses.
 */
export function stepSpring1D(
  state: Spring1D,
  target: number,
  stiffness: number,
  damping: number,
  rawDtSec: number,
): Spring1D {
  const clampedDt = Math.max(0, Math.min(SPRING_MAX_FRAME_DT_SEC, Number.isFinite(rawDtSec) ? rawDtSec : 0));
  if (clampedDt <= 0) return state;

  let remaining = clampedDt;
  let value = Number.isFinite(state.value) ? state.value : target;
  let velocity = Number.isFinite(state.velocity) ? state.velocity : 0;

  while (remaining > 0) {
    const dt = Math.min(SPRING_FIXED_DT_SEC, remaining);
    const force = (target - value) * stiffness;
    const accel = force - velocity * damping;
    velocity += accel * dt;
    value += velocity * dt;
    remaining -= dt;
  }

  if (Math.abs(target - value) < SPRING_SETTLE_POS_EPS && Math.abs(velocity) < SPRING_SETTLE_VEL_EPS) {
    value = target;
    velocity = 0;
  }

  state.value = value;
  state.velocity = velocity;
  return state;
}

/**
 * Rodrigues-style spherical projection of (yaw, pitch) onto a curved chibi face dome.
 * Eyes translate along the curved arc and foreshorten slightly toward the rim.
 */
export function projectSphericalGaze(
  yawDeg: number,
  pitchDeg: number,
  radius = EYE_SPHERE_RADIUS,
): { dx: number; dy: number; scaleX: number; scaleY: number } {
  const yawRad = (Math.max(-35, Math.min(35, yawDeg)) * Math.PI) / 180;
  const pitchRad = (Math.max(-25, Math.min(25, pitchDeg)) * Math.PI) / 180;
  const cosYaw = Math.cos(yawRad);
  const sinYaw = Math.sin(yawRad);
  const cosPitch = Math.cos(pitchRad);
  const sinPitch = Math.sin(pitchRad);

  const dx = radius * sinYaw * cosPitch;
  const dy = radius * sinPitch;
  const scaleX = Math.max(0.82, cosYaw);
  const scaleY = Math.max(0.86, cosPitch);
  return { dx, dy, scaleX, scaleY };
}

function singleBlinkCurve(localSec: number): number {
  if (localSec < 0) return 1;
  if (localSec < BLINK_CLOSE_SEC) {
    const t = localSec / BLINK_CLOSE_SEC;
    return 1 - 0.9 * (t * t);
  }
  const afterClose = localSec - BLINK_CLOSE_SEC;
  if (afterClose < BLINK_HOLD_SEC) return 0.1;
  const afterHold = afterClose - BLINK_HOLD_SEC;
  if (afterHold < BLINK_OPEN_SEC) {
    const t = afterHold / BLINK_OPEN_SEC;
    const easeOut = 1 - (1 - t) * (1 - t);
    return 0.1 + 0.9 * easeOut;
  }
  return 1;
}

/**
 * Deterministic clip-driven asymmetric blink curve (fast close, brief hold, soft open)
 * with natural periodic double-blinks every few cycles.
 */
export function evaluateBlinkOpenness(elapsedSec: number, phaseOffsetSec = 0): number {
  const t = Math.max(0, elapsedSec + phaseOffsetSec);
  const cycleIndex = Math.floor(t / BLINK_PERIOD_SEC);
  const inCycle = t - cycleIndex * BLINK_PERIOD_SEC;
  const firstStart = BLINK_PERIOD_SEC * 0.62;
  let openness = singleBlinkCurve(inCycle - firstStart);
  if (cycleIndex % DOUBLE_BLINK_EVERY_N_CYCLES === 1) {
    openness = Math.min(openness, singleBlinkCurve(inCycle - (firstStart + DOUBLE_BLINK_OFFSET_SEC)));
  }
  return Math.max(0.1, Math.min(1, openness));
}

/**
 * Advances the spring rig for the requested mood & elapsed clock and returns exact
 * SVG layer transforms ready for direct DOM attribute application.
 */
export function evaluateXiaoyangFrame(
  rig: XiaoyangSpringRig,
  mood: CompanionMood,
  elapsedSec: number,
  dtSec: number,
  reducedMotion = false,
): XiaoyangFramePose {
  const p = XIAOYANG_MOOD_PRESETS[mood] ?? XIAOYANG_MOOD_PRESETS.idle;

  if (reducedMotion) {
    const gaze = projectSphericalGaze(p.gazeYawBaseDeg, p.gazePitchBaseDeg);
    return {
      headTranslateY: p.headLiftPx,
      headRotateDeg: p.headTiltDeg,
      woolScaleX: 1,
      woolScaleY: 1,
      earLRotateDeg: p.earLBaseDeg,
      earRRotateDeg: p.earRBaseDeg,
      eyeOffsetX: gaze.dx,
      eyeOffsetY: gaze.dy,
      eyeScaleX: gaze.scaleX,
      eyeScaleY: gaze.scaleY * p.eyeScaleY,
      blinkScaleY: 1,
      ornamentTranslateY: 0,
      ornamentRotateDeg: 0,
      eyeStyle: p.eyeStyle,
      mouthStyle: p.mouthStyle,
      cheekBlush: p.cheekBlush,
      ornament: p.ornament,
    };
  }

  const tau = Math.PI * 2;
  const bobWave = Math.sin(elapsedSec * p.headBobFreqHz * tau);
  const targetHeadY = p.headLiftPx + bobWave * p.headBobAmp;
  const targetHeadTilt = p.headTiltDeg + Math.sin(elapsedSec * p.headBobFreqHz * 0.5 * tau + 0.6) * 2.1;
  const earWave = Math.sin(elapsedSec * p.earWagFreqHz * tau);
  const targetEarL = p.earLBaseDeg - earWave * p.earWagAmpDeg;
  const targetEarR = p.earRBaseDeg + Math.sin(elapsedSec * p.earWagFreqHz * tau + 0.45) * p.earWagAmpDeg;

  // Smooth step-like organic gaze wander (hold -> glance -> hold)
  const rawGaze = Math.sin(elapsedSec * p.gazeYawFreqHz * tau);
  const easedGaze = Math.sign(rawGaze) * Math.pow(Math.abs(rawGaze), 0.72);
  const targetYaw = p.gazeYawBaseDeg + easedGaze * p.gazeYawAmpDeg;
  const targetPitch = p.gazePitchBaseDeg + Math.cos(elapsedSec * p.gazeYawFreqHz * 0.85 * tau) * p.gazePitchAmpDeg;
  const targetOrnamentY = Math.sin(elapsedSec * 1.15 * tau) * 1.8;

  stepSpring1D(rig.headY, targetHeadY, p.stiffness, p.damping, dtSec);
  stepSpring1D(rig.headTilt, targetHeadTilt, p.stiffness * 0.85, p.damping, dtSec);
  stepSpring1D(rig.earL, targetEarL, p.stiffness * 1.15, p.damping * 0.85, dtSec);
  stepSpring1D(rig.earR, targetEarR, p.stiffness * 1.15, p.damping * 0.85, dtSec);
  stepSpring1D(rig.gazeYaw, targetYaw, 150, 18, dtSec);
  stepSpring1D(rig.gazePitch, targetPitch, 150, 18, dtSec);
  stepSpring1D(rig.eyeOpen, p.eyeScaleY, 210, 22, dtSec);
  stepSpring1D(rig.ornamentFloat, targetOrnamentY, 130, 16, dtSec);

  const gaze = projectSphericalGaze(rig.gazeYaw.value, rig.gazePitch.value);
  // Subtle squash-and-stretch on the wool crown coupled to vertical spring velocity
  const squash = Math.max(-0.045, Math.min(0.045, rig.headY.velocity * 0.0022));
  const blink =
    p.eyeStyle === "happy-arc" || p.eyeStyle === "sleepy"
      ? 1
      : evaluateBlinkOpenness(elapsedSec);

  return {
    headTranslateY: rig.headY.value,
    headRotateDeg: rig.headTilt.value,
    woolScaleX: 1 + squash,
    woolScaleY: 1 - squash,
    earLRotateDeg: rig.earL.value,
    earRRotateDeg: rig.earR.value,
    eyeOffsetX: gaze.dx,
    eyeOffsetY: gaze.dy,
    eyeScaleX: gaze.scaleX,
    eyeScaleY: gaze.scaleY * rig.eyeOpen.value,
    blinkScaleY: blink,
    ornamentTranslateY: rig.ornamentFloat.value,
    ornamentRotateDeg: Math.sin(elapsedSec * 0.9 * tau) * 7,
    eyeStyle: p.eyeStyle,
    mouthStyle: p.mouthStyle,
    cheekBlush: p.cheekBlush,
    ornament: p.ornament,
  };
}

/** Maps an active relay busy label to the most expressive Xiaoyang mood. */
export function deriveBusyMoodFromLabel(busyLabel?: string | null): CompanionMood {
  const s = (busyLabel ?? "").trim();
  if (!s) return "thinking";
  if (/(查|搜|浏览|网页|读|看|找|检索|search|browse|read|fetch|look)/i.test(s)) return "searching";
  if (/(编|写|改|测|构建|编译|修|code|build|test|fix|edit)/i.test(s)) return "coding";
  if (/(日程|任务|提醒|排期|日历|calendar|task|schedule)/i.test(s)) return "schedule";
  if (/(遥测|主机|监控|巡检|内存|CPU|metrics|host)/i.test(s)) return "telemetry";
  return "thinking";
}
