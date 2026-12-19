/**
 * Deterministic 2nd-order semi-implicit Euler spring-damper physics for 2.5D avatar parts
 * (head inertia, gaze smoothing, front/back hair sway, left/right ear bounce, accessories, hop).
 *
 * Frame delta `dt` is strictly clamped (`<= PHYSICS_MAX_FRAME_DT_SEC`) and sub-stepped
 * at `PHYSICS_FIXED_DT_SEC` so tab switches or huge frame hiccups never cause NaN or divergence.
 */

export const PHYSICS_FIXED_DT_SEC = 1 / 120;
export const PHYSICS_MAX_FRAME_DT_SEC = 0.05;
export const PHYSICS_MAX_VALUE = 3.0;
export const PHYSICS_MAX_VELOCITY = 24.0;
export const PHYSICS_SETTLE_POS_EPS = 0.0005;
export const PHYSICS_SETTLE_VEL_EPS = 0.001;

export interface SpringChannel {
  value: number;
  velocity: number;
}

export interface LiveAvatarPhysicsTargets {
  headX: number; // -1..1 yaw
  headY: number; // -1..1 pitch
  headZ: number; // -1..1 roll
  gazeX: number; // -1..1
  gazeY: number; // -1..1
  mouthOpen: number; // 0..1
  physicsStrength: number; // 0..1.5
}

export interface LiveAvatarPhysicsState {
  headX: SpringChannel;
  headY: SpringChannel;
  headZ: SpringChannel;
  gazeX: SpringChannel;
  gazeY: SpringChannel;
  mouthOpen: SpringChannel;
  hairFrontX: SpringChannel;
  hairFrontY: SpringChannel;
  hairBackX: SpringChannel;
  hairBackY: SpringChannel;
  earL: SpringChannel;
  earR: SpringChannel;
  accessoryX: SpringChannel;
  accessoryY: SpringChannel;
  hopY: SpringChannel;
}

function makeSpring(initial = 0): SpringChannel {
  return { value: initial, velocity: 0 };
}

export function createLiveAvatarPhysicsState(): LiveAvatarPhysicsState {
  return {
    headX: makeSpring(0),
    headY: makeSpring(0),
    headZ: makeSpring(0),
    gazeX: makeSpring(0),
    gazeY: makeSpring(0),
    mouthOpen: makeSpring(0),
    hairFrontX: makeSpring(0),
    hairFrontY: makeSpring(0),
    hairBackX: makeSpring(0),
    hairBackY: makeSpring(0),
    earL: makeSpring(0),
    earR: makeSpring(0),
    accessoryX: makeSpring(0),
    accessoryY: makeSpring(0),
    hopY: makeSpring(0),
  };
}

function clampSafe(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(min, Math.min(max, v));
}

/**
 * Integrates one 1D damped harmonic oscillator using bounded fixed sub-steps.
 */
export function stepSpringChannel(
  ch: SpringChannel,
  rawTarget: number,
  stiffness: number,
  damping: number,
  rawDtSec: number,
): SpringChannel {
  const target = clampSafe(rawTarget, -PHYSICS_MAX_VALUE, PHYSICS_MAX_VALUE);
  const dtTotal = clampSafe(rawDtSec, 0, PHYSICS_MAX_FRAME_DT_SEC);
  if (dtTotal <= 0) {
    ch.value = clampSafe(ch.value, -PHYSICS_MAX_VALUE, PHYSICS_MAX_VALUE);
    ch.velocity = clampSafe(ch.velocity, -PHYSICS_MAX_VELOCITY, PHYSICS_MAX_VELOCITY);
    return ch;
  }

  let value = clampSafe(ch.value, -PHYSICS_MAX_VALUE, PHYSICS_MAX_VALUE);
  let velocity = clampSafe(ch.velocity, -PHYSICS_MAX_VELOCITY, PHYSICS_MAX_VELOCITY);
  let rem = dtTotal;

  while (rem > 0) {
    const dt = Math.min(PHYSICS_FIXED_DT_SEC, rem);
    const accel = (target - value) * stiffness - velocity * damping;
    velocity = clampSafe(velocity + accel * dt, -PHYSICS_MAX_VELOCITY, PHYSICS_MAX_VELOCITY);
    value = clampSafe(value + velocity * dt, -PHYSICS_MAX_VALUE, PHYSICS_MAX_VALUE);
    rem -= dt;
  }

  if (Math.abs(target - value) < PHYSICS_SETTLE_POS_EPS && Math.abs(velocity) < PHYSICS_SETTLE_VEL_EPS) {
    value = target;
    velocity = 0;
  }

  ch.value = value;
  ch.velocity = velocity;
  return ch;
}

/**
 * Injects a cute tactile click-hop impulse into head, ears, hair, and accessories.
 */
export function triggerLiveAvatarTapHop(state: LiveAvatarPhysicsState, strength = 1): void {
  const s = clampSafe(strength, 0.25, 1.5);
  state.hopY.velocity = clampSafe(state.hopY.velocity - 4.4 * s, -PHYSICS_MAX_VELOCITY, PHYSICS_MAX_VELOCITY);
  state.earL.velocity = clampSafe(state.earL.velocity - 6.2 * s, -PHYSICS_MAX_VELOCITY, PHYSICS_MAX_VELOCITY);
  state.earR.velocity = clampSafe(state.earR.velocity + 6.2 * s, -PHYSICS_MAX_VELOCITY, PHYSICS_MAX_VELOCITY);
  state.hairFrontY.velocity = clampSafe(state.hairFrontY.velocity + 3.2 * s, -PHYSICS_MAX_VELOCITY, PHYSICS_MAX_VELOCITY);
  state.hairBackY.velocity = clampSafe(state.hairBackY.velocity + 4.1 * s, -PHYSICS_MAX_VELOCITY, PHYSICS_MAX_VELOCITY);
  state.accessoryY.velocity = clampSafe(state.accessoryY.velocity + 3.6 * s, -PHYSICS_MAX_VELOCITY, PHYSICS_MAX_VELOCITY);
}

/**
 * Steps the complete coupled spring-damper physics network by `dtSec`.
 * Secondary parts (hair, ears, accessories) respond dynamically to head velocity & hop inertia.
 */
export function stepLiveAvatarPhysics(
  state: LiveAvatarPhysicsState,
  targets: LiveAvatarPhysicsTargets,
  dtSec: number,
): LiveAvatarPhysicsState {
  const prevHeadX = clampSafe(state.headX.value, -PHYSICS_MAX_VALUE, PHYSICS_MAX_VALUE);
  const prevHeadY = clampSafe(state.headY.value, -PHYSICS_MAX_VALUE, PHYSICS_MAX_VALUE);
  const prevHeadZ = clampSafe(state.headZ.value, -PHYSICS_MAX_VALUE, PHYSICS_MAX_VALUE);
  const prevHopY = clampSafe(state.hopY.value, -PHYSICS_MAX_VALUE, PHYSICS_MAX_VALUE);

  stepSpringChannel(state.headX, clampSafe(targets.headX, -1, 1), 130, 17, dtSec);
  stepSpringChannel(state.headY, clampSafe(targets.headY, -1, 1), 130, 17, dtSec);
  stepSpringChannel(state.headZ, clampSafe(targets.headZ, -1, 1), 115, 16, dtSec);
  stepSpringChannel(state.gazeX, clampSafe(targets.gazeX, -1, 1), 240, 22, dtSec);
  stepSpringChannel(state.gazeY, clampSafe(targets.gazeY, -1, 1), 240, 22, dtSec);
  stepSpringChannel(state.mouthOpen, clampSafe(targets.mouthOpen, 0, 1), 260, 24, dtSec);
  stepSpringChannel(state.hopY, 0, 185, 13.5, dtSec);

  const phys = clampSafe(targets.physicsStrength, 0, 1.5);
  const clampedDt = clampSafe(dtSec, 0, PHYSICS_MAX_FRAME_DT_SEC);
  const invDt = clampedDt > 0.0005 ? 1 / clampedDt : 0;

  const headVelX = clampSafe((state.headX.value - prevHeadX) * invDt, -12, 12);
  const headVelY = clampSafe((state.headY.value - prevHeadY) * invDt, -12, 12);
  const headVelZ = clampSafe((state.headZ.value - prevHeadZ) * invDt, -12, 12);
  const hopVelY = clampSafe((state.hopY.value - prevHopY) * invDt, -12, 12);

  if (phys <= 0.001) {
    stepSpringChannel(state.hairFrontX, 0, 180, 26, dtSec);
    stepSpringChannel(state.hairFrontY, 0, 180, 26, dtSec);
    stepSpringChannel(state.hairBackX, 0, 180, 26, dtSec);
    stepSpringChannel(state.hairBackY, 0, 180, 26, dtSec);
    stepSpringChannel(state.earL, 0, 180, 26, dtSec);
    stepSpringChannel(state.earR, 0, 180, 26, dtSec);
    stepSpringChannel(state.accessoryX, 0, 180, 26, dtSec);
    stepSpringChannel(state.accessoryY, 0, 180, 26, dtSec);
    return state;
  }

  // Secondary inertial lag targets: moving head right drags hair gently left, then overshoots & settles
  const hairFrontTargetX = clampSafe((-headVelX * 0.14 + state.headZ.value * 0.35) * phys, -1.5, 1.5);
  const hairFrontTargetY = clampSafe((-headVelY * 0.10 - hopVelY * 0.14) * phys, -1.5, 1.5);
  const hairBackTargetX = clampSafe((-headVelX * 0.22 + state.headZ.value * 0.52) * phys, -1.8, 1.8);
  const hairBackTargetY = clampSafe((-headVelY * 0.14 - hopVelY * 0.18) * phys, -1.8, 1.8);
  const earLTarget = clampSafe((-headVelZ * 0.16 - headVelX * 0.10 + state.headZ.value * 0.25 - hopVelY * 0.16) * phys, -1.6, 1.6);
  const earRTarget = clampSafe((-headVelZ * 0.16 - headVelX * 0.10 + state.headZ.value * 0.25 + hopVelY * 0.16) * phys, -1.6, 1.6);
  const accTargetX = clampSafe((-headVelX * 0.12 + state.headZ.value * 0.22) * phys, -1.2, 1.2);
  const accTargetY = clampSafe((-hopVelY * 0.15 - headVelY * 0.08) * phys, -1.2, 1.2);

  stepSpringChannel(state.hairFrontX, hairFrontTargetX, 95, 9.5, dtSec);
  stepSpringChannel(state.hairFrontY, hairFrontTargetY, 105, 10.5, dtSec);
  stepSpringChannel(state.hairBackX, hairBackTargetX, 68, 7.2, dtSec);
  stepSpringChannel(state.hairBackY, hairBackTargetY, 76, 8.2, dtSec);
  stepSpringChannel(state.earL, earLTarget, 128, 9.2, dtSec);
  stepSpringChannel(state.earR, earRTarget, 128, 9.2, dtSec);
  stepSpringChannel(state.accessoryX, accTargetX, 115, 10.5, dtSec);
  stepSpringChannel(state.accessoryY, accTargetY, 120, 10.5, dtSec);

  return state;
}
