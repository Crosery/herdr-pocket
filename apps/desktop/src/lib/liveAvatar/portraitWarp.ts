import { HEAD_ROLL_MAX_RAD, type LiveAvatarEvaluatedPose as Pose } from "./deform";
import type { FaceSettings } from "./faceShaping";
import { ART_SIZE, EYES, MOUTH } from "./portraitPalette";

// All measurements refer to the painted 300-unit square. An inner feature
// scales about its own center, then tapers back to an immovable outer contour.
// Inverse sampling visits every output pixel once. No transparent cutouts,
// duplicate eyes or uncovered gaps, even when the user shrinks a feature.
function falloff(value: number, inner: number, outer: number) {
  const t = Math.min(1, Math.max(0, (outer - Math.abs(value)) / (outer - inner)));
  return t * t * (3 - 2 * t);
}

function mapAxis(d: number, move: number, scale: number, radius: number, edge: number) {
  const local = d - move;
  if (Math.abs(local) <= radius * scale) return local / scale;
  const sign = Math.sign(local);
  // Interpolate from the moved edge back to the fixed outer contour.
  const span = edge - sign * move - radius * scale;
  return sign * (edge - (edge - sign * d) * (edge - radius) / span);
}

export function eyeAnchors(s: FaceSettings) {
  // Eye-to-eye spacing is measured along the tilted eye line.
  return EYES.map(({ x, y }, i) => {
    const distance = (i ? 1 : -1) * s.separation * 0.4;
    return { x: x + distance, y: y + s.eyeY * 0.36 + distance * (EYES[1].y - EYES[0].y) / (EYES[1].x - EYES[0].x) };
  });
}

function features(s: FaceSettings, p: Pose) {
  const anchors = eyeAnchors(s);
  const eyes = EYES.map((iris, i) => {
    const smile = i ? p.eyeSmileR : p.eyeSmileL;
    const open = i ? p.eyeOpenR : p.eyeOpenL;
    // The lid covers the iris when closed. Do not grind a full iris down
    // to a single row, which pulls the bangs into the eye and aliases lashes.
    const close = smile || open < 0.4 ? 0 : 1 - open;
    return {
      // Lashes are wider towards each outer corner than the iris itself.
      x: iris.x + (i ? 3 : -4), y: iris.y - 2,
      rx: 20, ry: 18, edgeX: 37, edgeY: 35, iris,
      dx: anchors[i]!.x - iris.x, dy: anchors[i]!.y - iris.y,
      sx: s.eyeWidth / 100, sy: s.eyeHeight / 100 * (1 - close),
      curve: close * -4, tilt: close * (i ? -0.1 : -0.24),
    };
  });
  // The familiar open smile is already painted at 60% of the rig's jaw travel.
  // Expand less above that mark so a fully open mouth stays inside the chin.
  const openness = p.mouthOpen < 0.6 ? Math.max(0.12, p.mouthOpen / 0.6) : 1 + (p.mouthOpen - 0.6) / 2;
  return [...eyes, {
    ...MOUTH, rx: 13, ry: 11, edgeX: 25, edgeY: 24, iris: null,
    dx: 0, dy: s.mouthY * 0.22 + p.mouthShiftY * ART_SIZE,
    sx: s.mouthWidth / 100 * p.mouthScaleX * (p.mouthKind === "o" ? 0.75 : 1),
    sy: s.mouthHeight / 100 * p.mouthScaleY * openness,
    curve: p.mouthKind === "smile" ? -3 : 0, tilt: 0,
  }].filter(f => f.dx || f.dy || f.curve || f.sx !== 1 || f.sy !== 1 || (f.iris && (p.gazeX || p.gazeY)));
}

function sample(src: Uint8ClampedArray, out: Uint8ClampedArray, i: number, x: number, y: number) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const u = x - ix, v = y - iy;
  const a = (iy * ART_SIZE + ix) * 4;
  const b = a + ART_SIZE * 4;
  for (let c = 0; c < 3; c++) {
    const top = src[a + c]! * (1 - u) + src[a + c + 4]! * u;
    const bottom = src[b + c]! * (1 - u) + src[b + c + 4]! * u;
    out[i + c] = top * (1 - v) + bottom * v;
  }
}

// Camera turns are confined to the interior. The silhouette and rim stay
// anchored and automatic breathing moves the shoulders, never the whole face.
export function warpPortrait(src: Uint8ClampedArray, out: Uint8ClampedArray, shape: FaceSettings, pose: Pose) {
  const regions = features(shape, pose);
  const head = pose.angleX || pose.angleY || pose.angleZ || pose.hopY || pose.hairFrontX || pose.hairFrontY || pose.earL || pose.earR;
  if (!head && !pose.breath && regions.length === 0) return false;
  out.set(src);
  const half = ART_SIZE / 2;
  const boundary = ART_SIZE - 1;
  const roll = pose.angleZ * HEAD_ROLL_MAX_RAD;
  // When only the eyes or mouth are moving, visit just their active rows.
  const top = head || pose.breath ? 1 : Math.min(...regions.map(f => f.y - f.edgeY));
  const bottom = head || pose.breath ? boundary : Math.max(...regions.map(f => f.y + f.edgeY));
  for (let row = top; row < bottom; row++) for (let col = 1; col < boundary; col++) {
    let x = col, y = row;
    if (head) {
      const dx = col - half, dy = row - half;
      const weight = falloff(dx, 68, half - 1) * falloff(dy, 64, half - 1);
      x -= (pose.angleX * 14 - roll * dy) * weight;
      y -= (pose.angleY * 10 + roll * dx + pose.hopY * ART_SIZE) * weight;
      const hair = falloff(dy + 75, 12, 70) * weight;
      x -= pose.hairFrontX * 3 * hair;
      y -= pose.hairFrontY * 4 * hair;
      const ear = falloff(Math.abs(dx) - 96, 16, 48) * falloff(dy + 54, 28, 78);
      y -= (dx < 0 ? pose.earL : pose.earR) * 4 * ear;
    }
    if (pose.breath && row > 220) y += pose.breath * 2 * falloff(row - 260, 0, 39);
    for (const f of regions) {
      const u = x - f.x, v = y - f.y;
      if (Math.abs(u) >= f.edgeX || Math.abs(v) >= f.edgeY) continue;
      const side = falloff(u - f.dx, f.rx, f.edgeX - Math.abs(f.dx));
      const curve = f.curve * ((u - f.dx) / f.rx) ** 2 + (u - f.dx) * f.tilt;
      x += (mapAxis(u, f.dx, f.sx, f.rx, f.edgeX) - u) * falloff(v, f.ry, f.edgeY);
      y += (mapAxis(v, f.dy + curve * side, f.sy, f.ry, f.edgeY) - v) * side;
      if (f.iris && (pose.gazeX || pose.gazeY)) {
        // Only displace the pupil, fading to zero before the eyelid.
        const radius = ((x - f.iris.x) / 16) ** 2 + ((y - f.iris.y) / 16) ** 2;
        const weight = falloff(radius, 0.2, 1);
        x -= pose.gazeX * 2.5 * weight;
        y -= pose.gazeY * 2 * weight;
      }
    }
    if (x === col && y === row) continue;
    sample(src, out, (row * ART_SIZE + col) * 4, x, y);
  }
  return true;
}
