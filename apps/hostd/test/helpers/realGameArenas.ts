/**
 * Two 100% Real Playable HTML5 Local Games + Zero-Memory-Backdoor Pure Visual/DOM Perception
 * & Dual-Layer Tactical Strategy Planners for real Headless Chrome verification and benchmarking.
 *
 * Anti-cheat guarantee:
 * - Game A ("像素跑酷跳台"): Pure pixel-vision perception (`perceiveMarioFromFrameRgba`) decodes
 *   real CDP JPEG frames (`BrowserActionDriver.captureFrame()`) to locate the player, pits, spikes,
 *   patrolling enemies, moving platforms, coins, and stage-clear banner directly from RGB pixels
 *   with ZERO calls to `window.__marioReadState()` during gameplay.
 * - Game B ("雀台策略"): Pure DOM perception (`parseMahjongStateFromDomObservation`) parses ONLY
 *   visible DOM controls and rendered table text returned by `BrowserActionDriver.observe()` and
 *   computes shanten/ukeire independently inside the planner with ZERO calls to
 *   `window.__mahjongReadState()` during gameplay.
 * - Both pages record `__marioReadStateCalls` / `__mahjongReadStateCalls` so tests assert 0
 *   memory-backdoor reads occurred prior to post-game external grading.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import type { ActionChainActionDef } from "@herdr-pocket/protocol";
import { decodeJpegToRgba } from "../../src/portal/thumbResize.ts";
import type { ActionChainObservation } from "../../src/actionChain/desktopDriver.ts";
import type {
  ShortHorizonPlanner,
  ShortHorizonTacticalGoal,
  TacticalPlanInput,
} from "../../src/actionChain/dualLayerPlanner.ts";

// ---------------------------------------------------------------------------
// Centralized Named Constants (Zero Scattered Magic Numbers)
// ---------------------------------------------------------------------------

/** Mario HTML5 Canvas logical resolution & 60fps physics constants. */
export const MARIO_CANVAS_WIDTH = 960;
export const MARIO_CANVAS_HEIGHT = 540;
export const MARIO_GROUND_TOP_Y = 430;
export const MARIO_PLAYER_WIDTH_PX = 28;
export const MARIO_PLAYER_HEIGHT_PX = 36;
export const MARIO_RUN_SPEED_PX_S = 240;
export const MARIO_LEVEL_COUNT = 3;

/** Mario tactical planner kinematic timing bounds (derived from 240px/s horizontal speed & variable gravity). */
const MARIO_TAKEOFF_EDGE_BUFFER_PX = 26;
const MARIO_JUMP_TRIGGER_WINDOW_PX = 58;
const MARIO_ENEMY_TRIGGER_WINDOW_PX = 122;
const MARIO_MIN_RUN_HOLD_MS = 60;
const MARIO_MAX_RUN_HOLD_MS = 520;
const MARIO_WIDE_PIT_THRESHOLD_PX = 132;
const MARIO_STANDARD_JUMP_HOLD_MS = 395;
const MARIO_WIDE_JUMP_HOLD_MS = 455;
const MARIO_ENEMY_JUMP_HOLD_MS = 350;
const MARIO_SPIKE_JUMP_HOLD_MS = 315;
const MARIO_SHORT_HOP_HOLD_MS = 230;
const MARIO_MOVING_PLAT_INTERCEPT_TOLERANCE_PX = 72;
const MARIO_ELEVATED_Y_MARGIN_PX = 12;

/** Pure RGB pixel-vision detection thresholds (calibrated for JPEG q=65..85 chroma subsampling). */
const PIXEL_PLAYER_CAP_MIN_R = 190;
const PIXEL_PLAYER_CAP_MAX_G = 120;
const PIXEL_PLAYER_CAP_MIN_B = 115;
const PIXEL_PLAYER_CAP_MIN_RG_DIFF = 85;
const PIXEL_SPIKE_MIN_R = 190;
const PIXEL_SPIKE_MAX_G = 105;
const PIXEL_SPIKE_MAX_B = 100;
const PIXEL_SPIKE_MIN_RB_DIFF = 90;
const PIXEL_ENEMY_MIN_R = 85;
const PIXEL_ENEMY_MAX_R = 175;
const PIXEL_ENEMY_MAX_G = 95;
const PIXEL_ENEMY_MIN_B = 180;
const PIXEL_MOVING_PLAT_MIN_R = 200;
const PIXEL_MOVING_PLAT_MIN_G = 80;
const PIXEL_MOVING_PLAT_MAX_G = 158;
const PIXEL_MOVING_PLAT_MAX_B = 70;
const PIXEL_COIN_MIN_R = 200;
const PIXEL_COIN_MIN_G = 170;
const PIXEL_COIN_MAX_B = 85;
const PIXEL_GRASS_MAX_R = 60;
const PIXEL_GRASS_MIN_G = 95;
const PIXEL_GRASS_MAX_B = 95;
const PIXEL_DIRT_MIN_R = 85;
const PIXEL_DIRT_MAX_G = 80;
const PIXEL_DIRT_MAX_B = 55;
const PIXEL_CLEAR_BANNER_MAX_R = 95;
const PIXEL_CLEAR_BANNER_MIN_G = 165;
const PIXEL_CLEAR_BANNER_MAX_B = 135;
const PIXEL_CLEAR_BANNER_FILL_RATIO = 0.45;
const PIXEL_MIN_PIT_WIDTH_PX = 28;
const PIXEL_MIN_SPIKE_WIDTH_PX = 10;
const PIXEL_MIN_ENEMY_WIDTH_PX = 12;
const PIXEL_MIN_MOVING_PLAT_WIDTH_PX = 28;

/** Standard 136-tile Mahjong domain constants (34 distinct tiles x 4 copies, 4 melds + 1 pair). */
export const MAHJONG_TILE_TYPES = 34;
export const MAHJONG_COPIES_PER_TILE = 4;
export const MAHJONG_TOTAL_TILES = MAHJONG_TILE_TYPES * MAHJONG_COPIES_PER_TILE; // 136
export const MAHJONG_BENCH_SEEDS = [101, 202, 303, 404, 505] as const;

/** Standard Riichi/Classic Mahjong tile layout & shanten formula constants. */
const MAHJONG_SUIT_TILE_LIMIT = 27; // Indices 0..26 are numbered suits (m/p/s); 27..33 are honors (z)
const MAHJONG_SUIT_SIZE = 9; // Tiles 1..9 per numbered suit
const MAHJONG_SUIT_SEQ_MAX_POS = 6; // Max starting index within a 0..8 suit for a 3-tile sequence (7-8-9)
const MAHJONG_SUIT_ADJ_MAX_POS = 7; // Max starting index within a 0..8 suit for an adjacent 2-tile taatsu (8-9)
const MAHJONG_SUIT_TERMINAL_HIGH_POS = 8; // Index 8 within 0..8 suit represents terminal 9
const MAHJONG_REQUIRED_MELDS = 4; // Standard hand requires 4 melds + 1 pair
const MAHJONG_OPEN_BASE_SHANTEN = 8; // Base regular-hand shanten constant (8 - 2*melds - taatsu - pair)
const MAHJONG_CHIITOI_BASE_SHANTEN = 6; // Base Seven-Pairs shanten constant (6 - pairs + missingKinds)
const MAHJONG_CHIITOI_TARGET_KINDS = 7; // Seven distinct tile kinds required for Chiitoitsu
const MAHJONG_EAST_WIND_TILE = 27; // Tile index 27 = East wind (player seat/round yakuhai)
const MAHJONG_FIRST_DRAGON_TILE = 31; // Tile indices 31..33 = White/Green/Red dragons (yakuhai)
const MAHJONG_CALL_MAX_SHANTEN = 1; // Call Pon/Kan only when resulting hand reaches <= 1-shanten
const MAHJONG_PON_TILES_CONSUMED = 2; // Pon consumes 2 matching tiles from hand
const MAHJONG_KAN_TILES_CONSUMED = 3; // Open Kan consumes 3 matching tiles from hand

/** Tile-efficiency secondary shape-retention tie-breaker weights (applied strictly after shanten & ukeire). */
const MAHJONG_HONOR_DISCARD_PRIORITY = 4; // Prefer shedding isolated honors over connected simples
const MAHJONG_TERMINAL_DISCARD_PRIORITY = 2; // Prefer shedding isolated 1/9 terminals over 2..8 simples
const MAHJONG_ADJ_NEIGHBOR_SUPPORT = 2; // Adjacent +/-1 neighbor forms high-value ryanmen/sequence shape
const MAHJONG_GAP_NEIGHBOR_SUPPORT = 1; // One-gap +/-2 neighbor forms kanchan/suji shape
const MAHJONG_PAIR_COPY_SUPPORT = 2; // Duplicate tile forms pair/triplet potential

// ---------------------------------------------------------------------------
// Game A: Side-Scrolling Platformer Types, Pure Pixel Vision & HTML5 Page
// ---------------------------------------------------------------------------

export interface MarioPitInfo {
  startX: number;
  endX: number;
  width: number;
}

export interface MarioSpikeInfo {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface MarioEnemyInfo {
  id: number;
  x: number;
  y: number;
  w: number;
  h: number;
  vx: number;
  alive: boolean;
}

export interface MarioMovingPlatformInfo {
  id: number;
  x: number;
  y: number;
  w: number;
  h: number;
  vx: number;
}

export interface MarioCoinInfo {
  id: number;
  x: number;
  y: number;
  collected: boolean;
}

export interface MarioGameState {
  levelIndex: number;
  levelName: string;
  status: "playing" | "cleared";
  player: {
    x: number;
    y: number;
    vx: number;
    vy: number;
    w: number;
    h: number;
    onGround: boolean;
  };
  flagX: number;
  coinsCollected: number;
  coinsTotal: number;
  enemiesStomped: number;
  enemiesTotal: number;
  deaths: number;
  score: number;
  simTimeMs: number;
  pits: MarioPitInfo[];
  spikes: MarioSpikeInfo[];
  enemies: MarioEnemyInfo[];
  movingPlatforms: MarioMovingPlatformInfo[];
  coins: MarioCoinInfo[];
  telemetry: {
    keyDownCount: number;
    keyUpCount: number;
    autoRepeatCount: number;
    comboHoldOverlapMs: number;
    heldKeys: string[];
    distinctCodes: string[];
    readStateCalls: number;
  };
}

/** Pure pixel-vision perception decoded exclusively from real CDP JPEG screenshots (0 JS memory reads). */
export interface MarioPixelPerceivedState {
  cleared: boolean;
  playerDetected: boolean;
  player: {
    x: number;
    y: number;
    w: number;
    h: number;
    onGround: boolean;
  };
  pits: Array<{ startX: number; endX: number; width: number }>;
  spikes: Array<{ x: number; w: number }>;
  enemies: Array<{ x: number; w: number }>;
  movingPlatforms: Array<{ x: number; y: number; w: number }>;
  highCoins: Array<{ x: number; y: number }>;
  flagScreenX: number | null;
}

function findHorizontalRuns(
  mask: Uint8Array,
  minWidth: number,
  maxGapPx = 3,
): Array<{ start: number; end: number; width: number }> {
  const runs: Array<{ start: number; end: number; width: number }> = [];
  let inRun = false;
  let runStart = 0;
  let lastOn = 0;
  for (let x = 0; x < mask.length; x += 1) {
    if (mask[x]) {
      if (!inRun) {
        inRun = true;
        runStart = x;
      }
      lastOn = x;
    } else if (inRun && x - lastOn > maxGapPx) {
      const width = lastOn - runStart + 1;
      if (width >= minWidth) {
        runs.push({ start: runStart, end: lastOn + 1, width });
      }
      inRun = false;
    }
  }
  if (inRun) {
    const width = lastOn - runStart + 1;
    if (width >= minWidth) {
      runs.push({ start: runStart, end: lastOn + 1, width });
    }
  }
  return runs;
}

/**
 * Decodes real Mario game state strictly from raw rendered CDP JPEG pixels inside `canvasRect`.
 * Performs ZERO DOM-JS memory reads (`window.__marioReadState` is never invoked).
 */
export function perceiveMarioFromFrameRgba(input: {
  rgba: Uint8Array;
  imageWidth: number;
  imageHeight: number;
  canvasRect: { x: number; y: number; width: number; height: number };
  contentScale?: number;
}): MarioPixelPerceivedState {
  const { rgba, imageWidth, imageHeight, canvasRect } = input;
  const scale = input.contentScale && input.contentScale > 0 ? input.contentScale : 1;
  const ox = Math.round(canvasRect.x * scale);
  const oy = Math.round(canvasRect.y * scale);
  const cw = MARIO_CANVAS_WIDTH;
  const ch = MARIO_CANVAS_HEIGHT;
  const sxRatio = (canvasRect.width * scale) / cw;
  const syRatio = (canvasRect.height * scale) / ch;

  const sampleRgb = (cx: number, cy: number): [number, number, number] => {
    const px = Math.max(0, Math.min(imageWidth - 1, Math.round(ox + cx * sxRatio)));
    const py = Math.max(0, Math.min(imageHeight - 1, Math.round(oy + cy * syRatio)));
    const idx = (py * imageWidth + px) * 4;
    return [rgba[idx] ?? 0, rgba[idx + 1] ?? 0, rgba[idx + 2] ?? 0];
  };

  // 1. Detect centered STAGE CLEARED green top strip (cx=310..650, cy=182..194)
  let bannerGreen = 0;
  let bannerTotal = 0;
  for (let cy = 183; cy <= 193; cy += 2) {
    for (let cx = 315; cx <= 645; cx += 6) {
      const [r, g, b] = sampleRgb(cx, cy);
      bannerTotal += 1;
      if (r <= PIXEL_CLEAR_BANNER_MAX_R && g >= PIXEL_CLEAR_BANNER_MIN_G && b <= PIXEL_CLEAR_BANNER_MAX_B) {
        bannerGreen += 1;
      }
    }
  }
  const cleared = bannerTotal > 0 && bannerGreen / bannerTotal >= PIXEL_CLEAR_BANNER_FILL_RATIO;

  // 2. Detect player cap (vivid magenta #ec4899) verified by cobalt torso (#2563eb) directly below it
  let capMinX = cw;
  let capMaxX = -1;
  let capMinY = ch;
  let capPixels = 0;
  for (let cy = 110; cy <= MARIO_GROUND_TOP_Y - 12; cy += 2) {
    for (let cx = 4; cx < cw - 4; cx += 2) {
      const [r, g, b] = sampleRgb(cx, cy);
      if (
        r >= PIXEL_PLAYER_CAP_MIN_R &&
        g <= PIXEL_PLAYER_CAP_MAX_G &&
        b >= PIXEL_PLAYER_CAP_MIN_B &&
        r - g >= PIXEL_PLAYER_CAP_MIN_RG_DIFF
      ) {
        // Confirm cobalt blue torso (~24px below cap) so non-player accents never fool player tracking
        const torsoY = Math.min(ch - 2, cy + 24);
        const [tr, tg, tb] = sampleRgb(cx, torsoY);
        if (tb >= 175 && tr <= 95 && tg <= 145) {
          capPixels += 1;
          if (cx < capMinX) capMinX = cx;
          if (cx > capMaxX) capMaxX = cx;
          if (cy < capMinY) capMinY = cy;
        }
      }
    }
  }

  const playerDetected = capPixels >= 6 && capMaxX >= capMinX;
  const px = playerDetected ? capMinX : 60;
  const py = playerDetected ? capMinY : MARIO_GROUND_TOP_Y - MARIO_PLAYER_HEIGHT_PX;
  const playerBottom = py + MARIO_PLAYER_HEIGHT_PX;

  // Check if solid surface (grass, static platform, or moving platform) sits directly under player feet
  let onGround = playerBottom >= MARIO_GROUND_TOP_Y - 6;
  if (!onGround && playerDetected) {
    const footY = Math.min(ch - 2, playerBottom + 3);
    let supportCount = 0;
    for (let fx = Math.max(0, px + 4); fx <= Math.min(cw - 1, px + MARIO_PLAYER_WIDTH_PX - 4); fx += 4) {
      const [r, g, b] = sampleRgb(fx, footY);
      const isGrass = r <= PIXEL_GRASS_MAX_R && g >= PIXEL_GRASS_MIN_G && b <= PIXEL_GRASS_MAX_B;
      const isStaticPlat = r >= 115 && g >= 45 && g <= 110 && b <= 45;
      const isMovingPlat =
        r >= PIXEL_MOVING_PLAT_MIN_R &&
        g >= PIXEL_MOVING_PLAT_MIN_G &&
        g <= PIXEL_MOVING_PLAT_MAX_G &&
        b <= PIXEL_MOVING_PLAT_MAX_B;
      if (isGrass || isStaticPlat || isMovingPlat) supportCount += 1;
    }
    onGround = supportCount >= 2;
  }

  // 3. Detect pits by scanning ground grass/dirt band (cy=434..446)
  const pitMask = new Uint8Array(cw);
  for (let cx = 2; cx < cw - 2; cx += 1) {
    let groundHits = 0;
    for (const cy of [434, 440, 448]) {
      const [r, g, b] = sampleRgb(cx, cy);
      const isGrass = r <= PIXEL_GRASS_MAX_R && g >= PIXEL_GRASS_MIN_G && b <= PIXEL_GRASS_MAX_B;
      const isDirt = r >= PIXEL_DIRT_MIN_R && g <= PIXEL_DIRT_MAX_G && b <= PIXEL_DIRT_MAX_B;
      if (isGrass || isDirt) groundHits += 1;
    }
    if (groundHits === 0) pitMask[cx] = 1;
  }
  const pits = findHorizontalRuns(pitMask, PIXEL_MIN_PIT_WIDTH_PX, 4)
    .filter((r) => r.start > 10 && r.end < cw - 8)
    .map((r) => ({ startX: r.start, endX: r.end, width: r.width }));

  // 4. Detect spikes (bright red #ef4444 in ground hazard strip cy=415..428)
  const spikeMask = new Uint8Array(cw);
  for (let cx = 2; cx < cw - 2; cx += 1) {
    for (let cy = 416; cy <= 427; cy += 3) {
      const [r, g, b] = sampleRgb(cx, cy);
      if (
        r >= PIXEL_SPIKE_MIN_R &&
        g <= PIXEL_SPIKE_MAX_G &&
        b <= PIXEL_SPIKE_MAX_B &&
        r - b >= PIXEL_SPIKE_MIN_RB_DIFF
      ) {
        spikeMask[cx] = 1;
        break;
      }
    }
  }
  const spikes = findHorizontalRuns(spikeMask, PIXEL_MIN_SPIKE_WIDTH_PX, 5).map((r) => ({
    x: r.start,
    w: r.width,
  }));

  // 5. Detect patrolling enemies (vivid violet #7c3aed in enemy strip cy=405..427)
  const enemyMask = new Uint8Array(cw);
  for (let cx = 2; cx < cw - 2; cx += 1) {
    for (let cy = 406; cy <= 426; cy += 4) {
      const [r, g, b] = sampleRgb(cx, cy);
      if (
        r >= PIXEL_ENEMY_MIN_R &&
        r <= PIXEL_ENEMY_MAX_R &&
        g <= PIXEL_ENEMY_MAX_G &&
        b >= PIXEL_ENEMY_MIN_B
      ) {
        enemyMask[cx] = 1;
        break;
      }
    }
  }
  const enemies = findHorizontalRuns(enemyMask, PIXEL_MIN_ENEMY_WIDTH_PX, 4).map((r) => ({
    x: r.start,
    w: r.width,
  }));

  // 6. Detect moving platforms (vivid orange #f97316 in cy=360..392)
  const mpMask = new Uint8Array(cw);
  let mpY = 372;
  for (let cx = 2; cx < cw - 2; cx += 1) {
    for (let cy = 362; cy <= 390; cy += 4) {
      const [r, g, b] = sampleRgb(cx, cy);
      if (
        r >= PIXEL_MOVING_PLAT_MIN_R &&
        g >= PIXEL_MOVING_PLAT_MIN_G &&
        g <= PIXEL_MOVING_PLAT_MAX_G &&
        b <= PIXEL_MOVING_PLAT_MAX_B
      ) {
        mpMask[cx] = 1;
        mpY = cy;
        break;
      }
    }
  }
  const movingPlatforms = findHorizontalRuns(mpMask, PIXEL_MIN_MOVING_PLAT_WIDTH_PX, 4).map((r) => ({
    x: r.start,
    y: mpY,
    w: r.width,
  }));

  // 7. Detect elevated coins (gold #facc15 in cy=275..365)
  const coinMask = new Uint8Array(cw);
  const coinYByX = new Int16Array(cw);
  for (let cx = 4; cx < cw - 4; cx += 1) {
    for (let cy = 280; cy <= 362; cy += 6) {
      const [r, g, b] = sampleRgb(cx, cy);
      if (r >= PIXEL_COIN_MIN_R && g >= PIXEL_COIN_MIN_G && b <= PIXEL_COIN_MAX_B) {
        coinMask[cx] = 1;
        coinYByX[cx] = cy;
        break;
      }
    }
  }
  const highCoins = findHorizontalRuns(coinMask, 8, 3).map((r) => ({
    x: Math.round((r.start + r.end) / 2),
    y: coinYByX[Math.round((r.start + r.end) / 2)] || 320,
  }));

  // 8. Detect white vertical flagpole column (cy=260..410, solid white >= 75px)
  let flagScreenX: number | null = null;
  for (let cx = Math.max(8, px + 10); cx < cw - 8; cx += 2) {
    let whiteStreak = 0;
    for (let cy = 260; cy <= 410; cy += 4) {
      const [r, g, b] = sampleRgb(cx, cy);
      if (r >= 220 && g >= 220 && b >= 220) {
        whiteStreak += 4;
      }
    }
    if (whiteStreak >= 96) {
      flagScreenX = cx;
      break;
    }
  }

  return {
    cleared,
    playerDetected,
    player: {
      x: px,
      y: py,
      w: MARIO_PLAYER_WIDTH_PX,
      h: MARIO_PLAYER_HEIGHT_PX,
      onGround,
    },
    pits,
    spikes,
    enemies,
    movingPlatforms,
    highCoins,
    flagScreenX,
  };
}

/** Convenience wrapper decoding real CDP JPEG bytes directly into `MarioPixelPerceivedState`. */
export function perceiveMarioFromJpegBuffer(input: {
  jpegBytes: Buffer;
  canvasRect: { x: number; y: number; width: number; height: number };
  contentScale?: number;
}): MarioPixelPerceivedState {
  const decoded = decodeJpegToRgba(input.jpegBytes);
  if (!decoded) {
    throw new Error("perceiveMarioFromJpegBuffer failed to decode CDP JPEG frame");
  }
  return perceiveMarioFromFrameRgba({
    rgba: decoded.rgba,
    imageWidth: decoded.width,
    imageHeight: decoded.height,
    canvasRect: input.canvasRect,
    contentScale: input.contentScale,
  });
}

function buildMarioHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>像素跑酷跳台 · Real Physics Platformer</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0; padding: 0; background: #0f172a; color: #f8fafc;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      overflow: hidden;
    }
    #shell { width: 980px; margin: 12px auto; }
    #hud {
      display: flex; justify-content: space-between; align-items: center;
      background: #1e293b; border: 1px solid #334155; border-radius: 10px;
      padding: 8px 14px; margin-bottom: 10px; font-size: 13px;
    }
    .hud-group { display: flex; gap: 14px; align-items: center; }
    .pill {
      background: #0f172a; border: 1px solid #475569; border-radius: 6px;
      padding: 3px 9px; font-family: ui-monospace, SFMono-Regular, monospace;
    }
    #stage-wrap { position: relative; width: 960px; margin: 0 auto; }
    #game {
      display: block; width: 960px; height: 540px;
      border: 2px solid #f43f5e; border-radius: 10px; background: #1e3a5f;
      outline: none;
    }
    #toolbar {
      display: flex; gap: 10px; margin-top: 8px; justify-content: space-between; align-items: center;
    }
    button {
      background: #334155; color: #f8fafc; border: 1px solid #475569;
      border-radius: 6px; padding: 6px 12px; cursor: pointer; font-size: 12px;
    }
    button:hover { background: #475569; }
    #key-bar { font-family: monospace; font-size: 12px; color: #94a3b8; }
  </style>
</head>
<body>
  <div id="shell">
    <div id="hud">
      <div class="hud-group">
        <strong id="hud-level">Level 1</strong>
        <span class="pill" id="hud-status">STATUS: PLAYING</span>
        <span class="pill" id="hud-coins">COINS: 0/0</span>
        <span class="pill" id="hud-score">SCORE: 0</span>
        <span class="pill" id="hud-deaths">DEATHS: 0</span>
      </div>
      <div class="hud-group">
        <span class="pill" id="hud-pos">X: 60</span>
        <span class="pill" id="hud-held">HELD: NONE</span>
      </div>
    </div>
    <div id="stage-wrap">
      <canvas id="game" width="960" height="540" tabindex="0"></canvas>
    </div>
    <div id="toolbar">
      <div>
        <button id="btn-lvl-0" data-action-id="mario-level-0" type="button">关卡 1</button>
        <button id="btn-lvl-1" data-action-id="mario-level-1" type="button">关卡 2</button>
        <button id="btn-lvl-2" data-action-id="mario-level-2" type="button">关卡 3</button>
        <button id="btn-restart" data-action-id="mario-restart" type="button">重置本关</button>
      </div>
      <div id="key-bar">Controls: A / D Move, W / Space Variable-Height Hold Jump</div>
    </div>
  </div>
  <script>
    (function () {
      const canvas = document.getElementById('game');
      const ctx = canvas.getContext('2d');
      const W = 960;
      const H = 540;
      const GROUND_Y = 430;
      const PLAYER_W = 28;
      const PLAYER_H = 36;
      const RUN_SPEED = 240;
      const JUMP_VEL = -560;
      const GRAVITY_HOLD = 1040;
      const GRAVITY_FALL = 1620;
      const FIXED_DT = 1 / 60;

      const LEVELS = [
        {
          name: '第一关 · 双连坑与高台金币',
          flagX: 1760,
          grounds: [
            { x: 0, w: 380 },
            { x: 510, w: 350 },
            { x: 990, w: 370 },
            { x: 1500, w: 420 },
          ],
          platforms: [
            { x: 395, y: 335, w: 110, h: 16 },
          ],
          movingPlatforms: [
            { id: 1, baseX: 1388, y: 374, w: 86, h: 16, range: 26, speed: 1.4, phase: 0 },
          ],
          spikes: [
            { x: 642, y: GROUND_Y - 18, w: 46, h: 18 },
          ],
          enemies: [
            { id: 1, x: 1150, minX: 1030, maxX: 1300, vx: -68 },
          ],
          coins: [
            { id: 1, x: 220, y: 392 },
            { id: 2, x: 432, y: 298 },
            { id: 3, x: 472, y: 298 },
            { id: 4, x: 665, y: 338 },
            { id: 5, x: 925, y: 325 },
            { id: 6, x: 1430, y: 322 },
            { id: 7, x: 1645, y: 392 },
          ],
        },
        {
          name: '第二关 · 尖刺走廊与双高台',
          flagX: 1880,
          grounds: [
            { x: 0, w: 440 },
            { x: 575, w: 445 },
            { x: 1155, w: 405 },
            { x: 1695, w: 345 },
          ],
          platforms: [
            { x: 460, y: 340, w: 105, h: 16 },
            { x: 740, y: 332, w: 115, h: 16 },
          ],
          movingPlatforms: [
            { id: 1, baseX: 1046, y: 372, w: 86, h: 16, range: 24, speed: 1.5, phase: 0.7 },
          ],
          spikes: [
            { x: 238, y: GROUND_Y - 18, w: 44, h: 18 },
            { x: 1326, y: GROUND_Y - 18, w: 44, h: 18 },
          ],
          enemies: [
            { id: 1, x: 830, minX: 640, maxX: 950, vx: -72 },
            { id: 2, x: 1475, minX: 1410, maxX: 1525, vx: -58 },
          ],
          coins: [
            { id: 1, x: 260, y: 342 },
            { id: 2, x: 492, y: 302 },
            { id: 3, x: 534, y: 302 },
            { id: 4, x: 780, y: 294 },
            { id: 5, x: 822, y: 294 },
            { id: 6, x: 1088, y: 322 },
            { id: 7, x: 1625, y: 330 },
          ],
        },
        {
          name: '第三关 · 宽坑连跳极限冲刺',
          flagX: 1690,
          grounds: [
            { x: 0, w: 340 },
            { x: 475, w: 285 },
            { x: 905, w: 335 },
            { x: 1385, w: 435 },
          ],
          platforms: [
            { x: 785, y: 336, w: 105, h: 16 },
          ],
          movingPlatforms: [
            { id: 1, baseX: 1272, y: 372, w: 88, h: 16, range: 26, speed: 1.35, phase: 0.3 },
          ],
          spikes: [
            { x: 582, y: GROUND_Y - 18, w: 44, h: 18 },
          ],
          enemies: [
            { id: 1, x: 1075, minX: 950, maxX: 1190, vx: -70 },
          ],
          coins: [
            { id: 1, x: 408, y: 332 },
            { id: 2, x: 604, y: 340 },
            { id: 3, x: 816, y: 298 },
            { id: 4, x: 856, y: 298 },
            { id: 5, x: 1314, y: 320 },
            { id: 6, x: 1555, y: 392 },
          ],
        },
      ];

      const heldCodes = new Set();
      const telemetry = {
        keyDownCount: 0,
        keyUpCount: 0,
        autoRepeatCount: 0,
        comboHoldOverlapMs: 0,
        distinctCodes: new Set(),
        readStateCalls: 0,
      };

      let levelIndex = 0;
      let level = null;
      let status = 'playing';
      let simTime = 0;
      let deaths = 0;
      let score = 0;
      let player = null;
      let enemies = [];
      let coins = [];
      let movingPlatforms = [];
      let cameraX = 0;

      function computePits(grounds) {
        const sorted = grounds.slice().sort((a, b) => a.x - b.x);
        const pits = [];
        for (let i = 0; i < sorted.length - 1; i++) {
          const endPrev = sorted[i].x + sorted[i].w;
          const startNext = sorted[i + 1].x;
          if (startNext > endPrev + 4) {
            pits.push({ startX: endPrev, endX: startNext, width: startNext - endPrev });
          }
        }
        return pits;
      }

      function loadLevel(idx, keepTelemetry) {
        levelIndex = Math.max(0, Math.min(LEVELS.length - 1, idx | 0));
        level = LEVELS[levelIndex];
        status = 'playing';
        simTime = 0;
        deaths = 0;
        score = 0;
        cameraX = 0;
        player = { x: 60, y: GROUND_Y - PLAYER_H, vx: 0, vy: 0, w: PLAYER_W, h: PLAYER_H, onGround: true };
        enemies = level.enemies.map((e) => ({
          id: e.id, x: e.x, y: GROUND_Y - 26, w: 28, h: 26, minX: e.minX, maxX: e.maxX, vx: e.vx, alive: true,
        }));
        coins = level.coins.map((c) => ({ id: c.id, x: c.x, y: c.y, collected: false }));
        movingPlatforms = level.movingPlatforms.map((m) => ({
          id: m.id, baseX: m.baseX, x: m.baseX, y: m.y, w: m.w, h: m.h, range: m.range, speed: m.speed, phase: m.phase, vx: 0,
        }));
        if (!keepTelemetry) {
          heldCodes.clear();
          telemetry.keyDownCount = 0;
          telemetry.keyUpCount = 0;
          telemetry.autoRepeatCount = 0;
          telemetry.comboHoldOverlapMs = 0;
          telemetry.distinctCodes = new Set();
          telemetry.readStateCalls = 0;
        }
        updateHud();
        render();
      }

      function respawnPlayer() {
        deaths += 1;
        player.x = 60;
        player.y = GROUND_Y - PLAYER_H;
        player.vx = 0;
        player.vy = 0;
        player.onGround = true;
        cameraX = 0;
      }

      function isRightHeld() { return heldCodes.has('KeyD') || heldCodes.has('ArrowRight'); }
      function isLeftHeld() { return heldCodes.has('KeyA') || heldCodes.has('ArrowLeft'); }
      function isJumpHeld() { return heldCodes.has('Space') || heldCodes.has('KeyW') || heldCodes.has('ArrowUp'); }

      function mapKeyToCode(e) {
        if (e.code) return e.code;
        const k = (e.key || '').toLowerCase();
        if (k === 'd') return 'KeyD';
        if (k === 'a') return 'KeyA';
        if (k === 'w') return 'KeyW';
        if (k === ' ' || k === 'spacebar' || k === 'space') return 'Space';
        return e.key || '';
      }

      window.addEventListener('keydown', (e) => {
        const code = mapKeyToCode(e);
        if (code === 'Space' || code === 'ArrowUp' || code === 'ArrowRight' || code === 'ArrowLeft') {
          e.preventDefault();
        }
        telemetry.keyDownCount += 1;
        if (e.repeat) telemetry.autoRepeatCount += 1;
        telemetry.distinctCodes.add(code);
        heldCodes.add(code);
      });

      window.addEventListener('keyup', (e) => {
        const code = mapKeyToCode(e);
        telemetry.keyUpCount += 1;
        heldCodes.delete(code);
      });

      function rectOverlap(ax, ay, aw, ah, bx, by, bw, bh) {
        return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
      }

      function stepPhysics(dt) {
        if (status !== 'playing') return;
        simTime += dt;

        if ((isRightHeld() || isLeftHeld()) && isJumpHeld()) {
          telemetry.comboHoldOverlapMs += dt * 1000;
        }

        for (const mp of movingPlatforms) {
          const prevX = mp.x;
          mp.x = mp.baseX + Math.sin(simTime * mp.speed + mp.phase) * mp.range;
          mp.vx = (mp.x - prevX) / dt;
        }

        const moveDir = (isRightHeld() ? 1 : 0) - (isLeftHeld() ? 1 : 0);
        player.vx = moveDir * RUN_SPEED;

        if (isJumpHeld() && player.onGround) {
          player.vy = JUMP_VEL;
          player.onGround = false;
        }

        const gravity = (player.vy < 0 && isJumpHeld()) ? GRAVITY_HOLD : GRAVITY_FALL;
        player.vy = Math.min(820, player.vy + gravity * dt);

        const prevBottom = player.y + player.h;
        player.x = Math.max(0, player.x + player.vx * dt);
        player.y += player.vy * dt;
        player.onGround = false;

        for (const g of level.grounds) {
          if (player.x + player.w > g.x + 2 && player.x < g.x + g.w - 2) {
            if (player.vy >= 0 && prevBottom <= GROUND_Y + 8 && player.y + player.h >= GROUND_Y) {
              player.y = GROUND_Y - player.h;
              player.vy = 0;
              player.onGround = true;
            }
          }
        }

        for (const p of level.platforms) {
          if (player.x + player.w > p.x + 2 && player.x < p.x + p.w - 2) {
            if (player.vy >= 0 && prevBottom <= p.y + 10 && player.y + player.h >= p.y) {
              player.y = p.y - player.h;
              player.vy = 0;
              player.onGround = true;
            }
          }
        }

        for (const mp of movingPlatforms) {
          if (player.x + player.w > mp.x + 2 && player.x < mp.x + mp.w - 2) {
            if (player.vy >= 0 && prevBottom <= mp.y + 12 && player.y + player.h >= mp.y) {
              player.y = mp.y - player.h;
              player.vy = 0;
              player.onGround = true;
              player.x += mp.vx * dt;
            }
          }
        }

        if (player.y > H + 12) {
          respawnPlayer();
          return;
        }

        for (const sp of level.spikes) {
          if (rectOverlap(player.x + 4, player.y + 4, player.w - 8, player.h - 6, sp.x + 3, sp.y + 4, sp.w - 6, sp.h - 4)) {
            respawnPlayer();
            return;
          }
        }

        for (const en of enemies) {
          if (!en.alive) continue;
          en.x += en.vx * dt;
          if (en.x < en.minX) { en.x = en.minX; en.vx = Math.abs(en.vx); }
          if (en.x + en.w > en.maxX) { en.x = en.maxX - en.w; en.vx = -Math.abs(en.vx); }
          if (rectOverlap(player.x + 2, player.y + 2, player.w - 4, player.h - 2, en.x, en.y, en.w, en.h)) {
            if (player.vy > 0 && prevBottom <= en.y + 14) {
              en.alive = false;
              player.vy = -340;
              score += 100;
            } else {
              respawnPlayer();
              return;
            }
          }
        }

        for (const c of coins) {
          if (c.collected) continue;
          if (rectOverlap(player.x - 4, player.y - 4, player.w + 8, player.h + 8, c.x - 12, c.y - 12, 24, 24)) {
            c.collected = true;
            score += 50;
          }
        }

        if (player.x + player.w >= level.flagX) {
          status = 'cleared';
          score += 500;
        }

        cameraX = Math.max(0, Math.min(level.flagX - W + 200, player.x - 260));
      }

      function updateHud() {
        const collected = coins.filter((c) => c.collected).length;
        document.getElementById('hud-level').textContent = level.name;
        document.getElementById('hud-status').textContent = 'STATUS: ' + status.toUpperCase();
        document.getElementById('hud-coins').textContent = 'COINS: ' + collected + '/' + coins.length;
        document.getElementById('hud-score').textContent = 'SCORE: ' + score;
        document.getElementById('hud-deaths').textContent = 'DEATHS: ' + deaths;
        document.getElementById('hud-pos').textContent = 'X: ' + Math.round(player.x) + ' / ' + level.flagX;
        document.getElementById('hud-held').textContent = 'HELD: ' + (heldCodes.size ? Array.from(heldCodes).join('+') : 'NONE');
      }

      function render() {
        const grad = ctx.createLinearGradient(0, 0, 0, H);
        grad.addColorStop(0, '#1e3a8a');
        grad.addColorStop(1, '#38bdf8');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, W, H);

        ctx.fillStyle = 'rgba(15, 118, 110, 0.25)';
        for (let i = 0; i < 8; i++) {
          const hx = ((i * 290 - cameraX * 0.35) % (W + 300)) - 120;
          ctx.beginPath();
          ctx.arc(hx, GROUND_Y + 40, 140, Math.PI, 0);
          ctx.fill();
        }

        ctx.save();
        ctx.translate(-cameraX, 0);

        for (const g of level.grounds) {
          ctx.fillStyle = '#15803d';
          ctx.fillRect(g.x, GROUND_Y, g.w, 14);
          ctx.fillStyle = '#78350f';
          ctx.fillRect(g.x, GROUND_Y + 14, g.w, H - GROUND_Y);
          ctx.strokeStyle = '#92400e';
          for (let bx = g.x; bx < g.x + g.w; bx += 32) {
            ctx.strokeRect(bx, GROUND_Y + 14, 32, 24);
          }
        }

        for (const p of level.platforms) {
          ctx.fillStyle = '#92400e';
          ctx.fillRect(p.x, p.y, p.w, p.h);
          ctx.strokeStyle = '#fde68a';
          ctx.strokeRect(p.x + 1, p.y + 1, p.w - 2, p.h - 2);
        }

        // Moving platforms rendered in vivid orange (#f97316) for unambiguous pixel perception
        for (const mp of movingPlatforms) {
          ctx.fillStyle = '#f97316';
          ctx.fillRect(mp.x, mp.y, mp.w, mp.h);
          ctx.strokeStyle = '#ffedd5';
          ctx.strokeRect(mp.x + 1, mp.y + 1, mp.w - 2, mp.h - 2);
        }

        // Spikes rendered in pure bright red (#ef4444)
        for (const sp of level.spikes) {
          ctx.fillStyle = '#ef4444';
          const count = Math.max(2, Math.floor(sp.w / 14));
          const sw = sp.w / count;
          for (let i = 0; i < count; i++) {
            ctx.beginPath();
            ctx.moveTo(sp.x + i * sw, sp.y + sp.h);
            ctx.lineTo(sp.x + (i + 0.5) * sw, sp.y);
            ctx.lineTo(sp.x + (i + 1) * sw, sp.y + sp.h);
            ctx.closePath();
            ctx.fill();
          }
        }

        // Coins rendered in bright gold (#facc15)
        for (const c of coins) {
          if (c.collected) continue;
          ctx.fillStyle = '#facc15';
          ctx.beginPath();
          ctx.arc(c.x, c.y, 10, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#a16207';
          ctx.lineWidth = 2;
          ctx.stroke();
          ctx.lineWidth = 1;
        }

        // Patrolling enemies rendered in vivid violet (#7c3aed) with white eyes
        for (const en of enemies) {
          if (!en.alive) continue;
          ctx.fillStyle = '#7c3aed';
          ctx.fillRect(en.x, en.y, en.w, en.h);
          ctx.fillStyle = '#fef2f2';
          ctx.fillRect(en.x + 5, en.y + 6, 5, 5);
          ctx.fillRect(en.x + en.w - 10, en.y + 6, 5, 5);
        }

        // Goal flagpole rendered in solid bright white + bright cyan (active) / green (cleared) banner
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(level.flagX, GROUND_Y - 190, 6, 190);
        ctx.fillStyle = status === 'cleared' ? '#22c55e' : '#06b6d4';
        const flagY = status === 'cleared' ? GROUND_Y - 60 : GROUND_Y - 185;
        ctx.fillRect(level.flagX + 6, flagY, 44, 26);

        // Player rendered with vivid magenta cap (#ec4899) + peach face + cobalt torso
        ctx.fillStyle = '#ec4899';
        ctx.fillRect(player.x, player.y, player.w, 12);
        ctx.fillStyle = '#fed7aa';
        ctx.fillRect(player.x + 3, player.y + 12, player.w - 6, 10);
        ctx.fillStyle = '#2563eb';
        ctx.fillRect(player.x + 2, player.y + 22, player.w - 4, 14);

        ctx.restore();

        if (status === 'cleared') {
          ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
          ctx.fillRect(W / 2 - 190, 180, 380, 100);
          ctx.fillStyle = '#22c55e';
          ctx.fillRect(W / 2 - 190, 180, 380, 18);
          ctx.strokeStyle = '#22c55e';
          ctx.strokeRect(W / 2 - 190, 180, 380, 100);
          ctx.fillStyle = '#4ade80';
          ctx.font = 'bold 24px sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText('STAGE CLEARED', W / 2, 232);
          ctx.fillStyle = '#f8fafc';
          ctx.font = '14px monospace';
          ctx.fillText('SCORE ' + score + '  COINS ' + coins.filter((c) => c.collected).length + '/' + coins.length, W / 2, 260);
          ctx.textAlign = 'left';
        }
      }

      document.getElementById('btn-lvl-0').addEventListener('click', () => loadLevel(0, false));
      document.getElementById('btn-lvl-1').addEventListener('click', () => loadLevel(1, false));
      document.getElementById('btn-lvl-2').addEventListener('click', () => loadLevel(2, false));
      document.getElementById('btn-restart').addEventListener('click', () => loadLevel(levelIndex, false));

      window.__marioLoadLevel = function (idx) {
        loadLevel(idx, false);
        canvas.focus();
        return true;
      };

      window.__marioReadState = function () {
        telemetry.readStateCalls += 1;
        return {
          levelIndex,
          levelName: level.name,
          status,
          player: {
            x: Number(player.x.toFixed(1)),
            y: Number(player.y.toFixed(1)),
            vx: Number(player.vx.toFixed(1)),
            vy: Number(player.vy.toFixed(1)),
            w: player.w,
            h: player.h,
            onGround: player.onGround,
          },
          flagX: level.flagX,
          coinsCollected: coins.filter((c) => c.collected).length,
          coinsTotal: coins.length,
          enemiesStomped: enemies.filter((e) => !e.alive).length,
          enemiesTotal: enemies.length,
          deaths,
          score,
          simTimeMs: Math.round(simTime * 1000),
          pits: computePits(level.grounds),
          spikes: level.spikes.map((s) => ({ ...s })),
          enemies: enemies.map((e) => ({ id: e.id, x: Number(e.x.toFixed(1)), y: e.y, w: e.w, h: e.h, vx: e.vx, alive: e.alive })),
          movingPlatforms: movingPlatforms.map((m) => ({ id: m.id, x: Number(m.x.toFixed(1)), y: m.y, w: m.w, h: m.h, vx: Number(m.vx.toFixed(1)) })),
          coins: coins.map((c) => ({ id: c.id, x: c.x, y: c.y, collected: c.collected })),
          telemetry: {
            keyDownCount: telemetry.keyDownCount,
            keyUpCount: telemetry.keyUpCount,
            autoRepeatCount: telemetry.autoRepeatCount,
            comboHoldOverlapMs: Math.round(telemetry.comboHoldOverlapMs),
            heldKeys: Array.from(heldCodes),
            distinctCodes: Array.from(telemetry.distinctCodes),
            readStateCalls: telemetry.readStateCalls,
          },
        };
      };

      loadLevel(0, false);
      canvas.focus();

      let lastTs = performance.now();
      let acc = 0;
      function loop(ts) {
        const elapsed = Math.min(0.05, Math.max(0, (ts - lastTs) / 1000));
        lastTs = ts;
        acc += elapsed;
        while (acc >= FIXED_DT) {
          stepPhysics(FIXED_DT);
          acc -= FIXED_DT;
        }
        updateHud();
        render();
        requestAnimationFrame(loop);
      }
      requestAnimationFrame(loop);
    })();
  </script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Game A: Pure Pixel-Vision Upper-Tier Short-Horizon Tactical Planner
// ---------------------------------------------------------------------------

export function summarizeMarioPixelStateForPlanner(state: MarioPixelPerceivedState): string {
  const px = state.player.x;
  const nextPit = state.pits.find((p) => p.endX > px + 6);
  const nextSpike = state.spikes.find((s) => s.x + s.w > px + 4);
  const nextEnemy = state.enemies.find((e) => e.x + e.w > px + 4);
  return [
    `PixelVision: cleared=${state.cleared}, playerDetected=${state.playerDetected}`,
    `PlayerScreen: x=${state.player.x}, y=${state.player.y}, onGround=${state.player.onGround}`,
    nextPit ? `NextPitScreen: startX=${nextPit.startX}, endX=${nextPit.endX}, width=${nextPit.width}` : "NextPitScreen: none",
    nextSpike ? `NextSpikeScreen: x=${nextSpike.x}, w=${nextSpike.w}` : "NextSpikeScreen: none",
    nextEnemy ? `NextEnemyScreen: x=${nextEnemy.x}, w=${nextEnemy.w}` : "NextEnemyScreen: none",
    state.flagScreenX !== null ? `FlagScreenX: ${state.flagScreenX}` : "FlagScreenX: offscreen",
  ].join("\n");
}

/**
 * Pure Pixel-Vision Short-Horizon Tactical Planner for Mario.
 * Consumes ONLY `MarioPixelPerceivedState` decoded from real CDP JPEG pixels
 * and always supplies >= 2 candidate tactical actions on every decision point.
 */
export class MarioPixelVisionPlanner implements ShortHorizonPlanner<MarioPixelPerceivedState> {
  readonly name = "mario-pure-pixel-vision-planner";

  async plan(input: TacticalPlanInput<MarioPixelPerceivedState>): Promise<ShortHorizonTacticalGoal> {
    const startedAt = performance.now();
    const { state } = input;
    const px = state.player.x;
    const playerRight = px + state.player.w;
    const playerBottom = state.player.y + state.player.h;

    // 1. Elevated platform / moving platform above pit -> hop/run onto far bank
    if (playerBottom < MARIO_GROUND_TOP_Y - MARIO_ELEVATED_Y_MARGIN_PX) {
      const activePit = state.pits.find((p) => playerRight > p.startX - 10 && px < p.endX + 10);
      if (activePit) {
        const clearPx = Math.max(80, activePit.endX - px + 46);
        const totalMs = Math.min(820, Math.max(280, Math.round((clearPx / MARIO_RUN_SPEED_PX_S) * 1000)));
        const hopMs = Math.min(260, Math.round(totalMs * 0.45));
        const carryMs = Math.max(120, totalMs - hopMs);
        const actions: ActionChainActionDef[] = [
          {
            id: "elevated_clear_pit",
            kind: "batch",
            label: "高台/移动平台 D+Space 连续跃向对岸",
            targetMode: "none",
            microBatch: [
              { kind: "key_down", key: "d" },
              { kind: "key_hold", keys: ["Space"], holdMs: hopMs },
              { kind: "wait", waitMs: carryMs },
              { kind: "key_up", key: "d" },
            ],
          },
          {
            id: "elevated_run_off",
            kind: "key_hold",
            label: "高台直接向右滑落对岸",
            targetMode: "none",
            keys: ["d"],
            holdMs: totalMs,
          },
        ];
        return {
          id: "mario_px_elevated_clear",
          objective: `视觉识别身处高台/移动平台上方，D+Space 跃向对岸地面 (pitEnd=${activePit.endX}px)`,
          rationale: `pixel-detected elevated y=${state.player.y} over pit [${activePit.startX}..${activePit.endX}]`,
          actions,
          chosenActionId: "elevated_clear_pit",
          plannerSource: "strategy",
          plannerMs: Number((performance.now() - startedAt).toFixed(2)),
        };
      }
    }

    // 2. Collect visible upcoming hazards ahead of player strictly from pixel-detected screen coords
    type PixelHazard =
      | { kind: "pit"; dist: number; startX: number; endX: number; width: number }
      | { kind: "spike"; dist: number; startX: number; width: number }
      | { kind: "enemy"; dist: number; startX: number; width: number };

    const hazards: PixelHazard[] = [];
    for (const pit of state.pits) {
      if (pit.startX > playerRight - 16) {
        hazards.push({ kind: "pit", dist: pit.startX - playerRight, startX: pit.startX, endX: pit.endX, width: pit.width });
      }
    }
    for (const sp of state.spikes) {
      if (sp.x + sp.w > px + 4) {
        hazards.push({ kind: "spike", dist: sp.x - playerRight, startX: sp.x, width: sp.w });
      }
    }
    for (const en of state.enemies) {
      if (en.x + en.w > px + 4) {
        hazards.push({ kind: "enemy", dist: en.x - playerRight, startX: en.x, width: en.w });
      }
    }
    hazards.sort((a, b) => a.dist - b.dist);
    const nearest = hazards[0];

    // 3. Airborne recovery
    if (!state.player.onGround) {
      const actions: ActionChainActionDef[] = [
        {
          id: "air_steer_right",
          kind: "key_hold",
          label: "空中向右微调着陆",
          targetMode: "none",
          keys: ["d"],
          holdMs: 130,
        },
        {
          id: "air_wait_land",
          kind: "wait",
          label: "保持惯性等待自然着陆",
          targetMode: "none",
          waitMs: 80,
        },
      ];
      return {
        id: "mario_px_air_steer",
        objective: "视觉识别角色腾空中，继续向右微调平稳落至地面",
        rationale: `pixel-detected airborne at screen (${px}, ${state.player.y})`,
        actions,
        chosenActionId: "air_steer_right",
        plannerSource: "strategy",
        plannerMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    }

    // 4. No visible hazards ahead -> advance / sprint to flagpole
    if (!nearest) {
      const remainingPx =
        state.flagScreenX !== null ? Math.max(48, state.flagScreenX - px + 36) : 135;
      const sprintMs = Math.max(
        MARIO_MIN_RUN_HOLD_MS,
        Math.min(MARIO_MAX_RUN_HOLD_MS, Math.round((remainingPx / MARIO_RUN_SPEED_PX_S) * 1000)),
      );
      const actions: ActionChainActionDef[] = [
        {
          id: "sprint_right",
          kind: "key_hold",
          label: "向右全速推进/触碰旗杆",
          targetMode: "none",
          keys: ["d"],
          holdMs: sprintMs,
        },
        {
          id: "hop_right",
          kind: "key_hold",
          label: "D+Space 小跳推进",
          targetMode: "none",
          keys: ["d", "Space"],
          holdMs: MARIO_SHORT_HOP_HOLD_MS,
        },
      ];
      return {
        id: "mario_px_sprint",
        objective:
          state.flagScreenX !== null
            ? `视觉锁定终点旗杆 (screenX=${state.flagScreenX})，冲刺 ${sprintMs}ms 通关`
            : `前方视野畅通，向右推进 ${sprintMs}ms 探索后续区域`,
        rationale: `no hazards in viewport; flagScreenX=${state.flagScreenX ?? "none"}`,
        actions,
        chosenActionId: "sprint_right",
        plannerSource: "strategy",
        plannerMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    }

    // 5. Elevated gold coin visible ahead before next hazard
    const reachableCoin = state.highCoins.find(
      (c) => c.x > px + 10 && c.x < nearest.startX - 75 && c.y < 360,
    );
    if (reachableCoin && reachableCoin.x - playerRight <= 85) {
      const actions: ActionChainActionDef[] = [
        {
          id: "combo_jump_coin",
          kind: "batch",
          label: "D+Space 组合长按起跳收集高台金币",
          targetMode: "none",
          microBatch: [
            { kind: "key_down", key: "d" },
            { kind: "key_hold", keys: ["Space"], holdMs: MARIO_STANDARD_JUMP_HOLD_MS },
            { kind: "wait", waitMs: 160 },
            { kind: "key_up", key: "d" },
          ],
        },
        {
          id: "skip_coin_run",
          kind: "key_hold",
          label: "放弃高台金币继续直跑",
          targetMode: "none",
          keys: ["d"],
          holdMs: 140,
        },
      ];
      return {
        id: "mario_px_grab_coin",
        objective: "视觉发现前方高台金币，D+Space 组合长按起跳收集",
        rationale: `pixel-detected high coin at (${reachableCoin.x}, ${reachableCoin.y})`,
        actions,
        chosenActionId: "combo_jump_coin",
        plannerSource: "strategy",
        plannerMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    }

    // 6. Pit ahead
    if (nearest.kind === "pit") {
      const mp = state.movingPlatforms.find(
        (m) => m.x + m.w > nearest.startX - 20 && m.x < nearest.endX + 20,
      );
      if (nearest.dist > MARIO_JUMP_TRIGGER_WINDOW_PX) {
        const travelPx = Math.max(16, nearest.dist - MARIO_TAKEOFF_EDGE_BUFFER_PX);
        const runMs = Math.max(
          MARIO_MIN_RUN_HOLD_MS,
          Math.min(MARIO_MAX_RUN_HOLD_MS, Math.round((travelPx / MARIO_RUN_SPEED_PX_S) * 1000)),
        );
        const actions: ActionChainActionDef[] = [
          {
            id: "approach_pit_edge",
            kind: "key_hold",
            label: "逼近深坑起跳区",
            targetMode: "none",
            keys: ["d"],
            holdMs: runMs,
          },
          {
            id: "early_combo_jump",
            kind: "key_hold",
            label: "提前 D+Space 组合起跳",
            targetMode: "none",
            keys: ["d", "Space"],
            holdMs: MARIO_STANDARD_JUMP_HOLD_MS,
          },
        ];
        return {
          id: "mario_px_approach_pit",
          objective: `视觉识别前方深坑 (距坑沿 ${Math.round(nearest.dist)}px)，先向右逼近起跳点`,
          rationale: `pixel pit [${nearest.startX}..${nearest.endX}] approach ${Math.round(travelPx)}px`,
          actions,
          chosenActionId: "approach_pit_edge",
          plannerSource: "strategy",
          plannerMs: Number((performance.now() - startedAt).toFixed(2)),
        };
      }

      if (mp && mp.x - nearest.startX > MARIO_MOVING_PLAT_INTERCEPT_TOLERANCE_PX) {
        const actions: ActionChainActionDef[] = [
          {
            id: "wait_moving_platform",
            kind: "wait",
            label: "等待橙色移动平台回摆靠拢",
            targetMode: "none",
            waitMs: 110,
          },
          {
            id: "jump_moving_platform",
            kind: "batch",
            label: "直接 D+Space 飞越移动平台深坑",
            targetMode: "none",
            microBatch: [
              { kind: "key_down", key: "d" },
              { kind: "key_hold", keys: ["Space"], holdMs: MARIO_WIDE_JUMP_HOLD_MS },
              { kind: "wait", waitMs: 470 },
              { kind: "key_up", key: "d" },
            ],
          },
        ];
        return {
          id: "mario_px_wait_mp",
          objective: "视觉识别移动平台偏远，短暂等待其靠拢起跳窗口",
          rationale: `pixel moving platform at x=${mp.x} vs pitStart=${nearest.startX}`,
          actions,
          chosenActionId: "wait_moving_platform",
          plannerSource: "strategy",
          plannerMs: Number((performance.now() - startedAt).toFixed(2)),
        };
      }

      const requiredFlightPx = Math.max(190, nearest.dist + nearest.width + state.player.w + 34);
      const totalFlightMs = Math.min(990, Math.max(770, Math.round((requiredFlightPx / MARIO_RUN_SPEED_PX_S) * 1000)));
      const jumpHoldMs =
        nearest.width >= MARIO_WIDE_PIT_THRESHOLD_PX
          ? MARIO_WIDE_JUMP_HOLD_MS
          : MARIO_STANDARD_JUMP_HOLD_MS;
      const carryMs = Math.max(270, totalFlightMs - jumpHoldMs);
      const actions: ActionChainActionDef[] = [
        {
          id: "combo_jump_pit",
          kind: "batch",
          label: "D+Space 连续组合长按飞越前方深坑并吃高台金币",
          targetMode: "none",
          microBatch: [
            { kind: "key_down", key: "d" },
            { kind: "key_hold", keys: ["Space"], holdMs: jumpHoldMs },
            { kind: "wait", waitMs: carryMs },
            { kind: "key_up", key: "d" },
          ],
        },
        {
          id: "approach_pit_edge",
          kind: "key_hold",
          label: "微步逼近坑沿",
          targetMode: "none",
          keys: ["d"],
          holdMs: MARIO_MIN_RUN_HOLD_MS,
        },
      ];
      return {
        id: "mario_px_clear_pit",
        objective: `视觉锁定 ${Math.round(nearest.width)}px 深坑，D+Space 组合长按 (${jumpHoldMs}+${carryMs}ms) 飞越并吃高台金币`,
        rationale: `pixel pit [${nearest.startX}..${nearest.endX}] dist=${Math.round(nearest.dist)}px`,
        actions,
        chosenActionId: "combo_jump_pit",
        plannerSource: "strategy",
        plannerMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    }

    // 7. Spikes ahead
    if (nearest.kind === "spike") {
      if (nearest.dist > MARIO_JUMP_TRIGGER_WINDOW_PX) {
        const travelPx = Math.max(16, nearest.dist - MARIO_TAKEOFF_EDGE_BUFFER_PX);
        const runMs = Math.max(
          MARIO_MIN_RUN_HOLD_MS,
          Math.min(MARIO_MAX_RUN_HOLD_MS, Math.round((travelPx / MARIO_RUN_SPEED_PX_S) * 1000)),
        );
        const actions: ActionChainActionDef[] = [
          {
            id: "approach_spike",
            kind: "key_hold",
            label: "逼近红色尖刺起跳点",
            targetMode: "none",
            keys: ["d"],
            holdMs: runMs,
          },
          {
            id: "early_jump_spike",
            kind: "key_hold",
            label: "提前 D+Space 起跳",
            targetMode: "none",
            keys: ["d", "Space"],
            holdMs: MARIO_SPIKE_JUMP_HOLD_MS,
          },
        ];
        return {
          id: "mario_px_approach_spike",
          objective: `视觉识别前方红色尖刺 (距 ${Math.round(nearest.dist)}px)，逼近起跳点`,
          rationale: `pixel spike at x=${nearest.startX}`,
          actions,
          chosenActionId: "approach_spike",
          plannerSource: "strategy",
          plannerMs: Number((performance.now() - startedAt).toFixed(2)),
        };
      }
      const requiredClearPx = Math.max(125, nearest.dist + nearest.width + state.player.w + 28);
      const totalMs = Math.min(730, Math.max(540, Math.round((requiredClearPx / MARIO_RUN_SPEED_PX_S) * 1000)));
      const carryMs = Math.max(180, totalMs - MARIO_SPIKE_JUMP_HOLD_MS);
      const actions: ActionChainActionDef[] = [
        {
          id: "combo_jump_spike",
          kind: "batch",
          label: "D+Space 组合长按跳过尖刺并吃上方金币",
          targetMode: "none",
          microBatch: [
            { kind: "key_down", key: "d" },
            { kind: "key_hold", keys: ["Space"], holdMs: MARIO_SPIKE_JUMP_HOLD_MS },
            { kind: "wait", waitMs: carryMs },
            { kind: "key_up", key: "d" },
          ],
        },
        {
          id: "short_hop_spike",
          kind: "key_hold",
          label: "D+Space 短跳越过尖刺",
          targetMode: "none",
          keys: ["d", "Space"],
          holdMs: MARIO_SHORT_HOP_HOLD_MS,
        },
      ];
      return {
        id: "mario_px_clear_spike",
        objective: "视觉锁定尖刺起跳窗口，D+Space 组合长按跳过并收集上方金币",
        rationale: `pixel spike x=${nearest.startX} dist=${Math.round(nearest.dist)}px`,
        actions,
        chosenActionId: "combo_jump_spike",
        plannerSource: "strategy",
        plannerMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    }

    // 8. Patrolling violet enemy ahead
    if (nearest.dist > MARIO_ENEMY_TRIGGER_WINDOW_PX) {
      const travelPx = Math.max(16, nearest.dist - 88);
      const runMs = Math.max(
        MARIO_MIN_RUN_HOLD_MS,
        Math.min(MARIO_MAX_RUN_HOLD_MS, Math.round((travelPx / MARIO_RUN_SPEED_PX_S) * 1000)),
      );
      const actions: ActionChainActionDef[] = [
        {
          id: "approach_enemy",
          kind: "key_hold",
          label: "接近紫色巡逻敌人准备起跳",
          targetMode: "none",
          keys: ["d"],
          holdMs: runMs,
        },
        {
          id: "preemptive_jump_enemy",
          kind: "key_hold",
          label: "提前 D+Space 预判起跳",
          targetMode: "none",
          keys: ["d", "Space"],
          holdMs: MARIO_ENEMY_JUMP_HOLD_MS,
        },
      ];
      return {
        id: "mario_px_approach_enemy",
        objective: `视觉识别前方巡逻敌人 (距敌 ${Math.round(nearest.dist)}px)，逼近踩踏起跳区`,
        rationale: `pixel enemy at x=${nearest.startX}`,
        actions,
        chosenActionId: "approach_enemy",
        plannerSource: "strategy",
        plannerMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    }

    const actions: ActionChainActionDef[] = [
      {
        id: "combo_jump_enemy",
        kind: "batch",
        label: "D+Space 组合长按踩踏或飞越巡逻敌人",
        targetMode: "none",
        microBatch: [
          { kind: "key_down", key: "d" },
          { kind: "key_hold", keys: ["Space"], holdMs: MARIO_ENEMY_JUMP_HOLD_MS },
          { kind: "wait", waitMs: 280 },
          { kind: "key_up", key: "d" },
        ],
      },
      {
        id: "retreat_step_left",
        kind: "key_hold",
        label: "后撤拉开与敌人身距",
        targetMode: "none",
        keys: ["a"],
        holdMs: 110,
      },
    ];
    return {
      id: "mario_px_clear_enemy",
      objective: "视觉进入敌人起跳窗口，D+Space 组合长按踩踏或飞越前方巡逻敌人",
      rationale: `pixel enemy at x=${nearest.startX} dist=${Math.round(nearest.dist)}px`,
      actions,
      chosenActionId: "combo_jump_enemy",
      plannerSource: "strategy",
      plannerMs: Number((performance.now() - startedAt).toFixed(2)),
    };
  }
}

// ---------------------------------------------------------------------------
// Game B: 14-Tile Riichi / Classic Mahjong Exact Shanten Engine & Web Game
// ---------------------------------------------------------------------------

export const MAHJONG_TILE_NAMES: readonly string[] = [
  "1m", "2m", "3m", "4m", "5m", "6m", "7m", "8m", "9m",
  "1p", "2p", "3p", "4p", "5p", "6p", "7p", "8p", "9p",
  "1s", "2s", "3s", "4s", "5s", "6s", "7s", "8s", "9s",
  "1z", "2z", "3z", "4z", "5z", "6z", "7z",
] as const;

export const MAHJONG_TILE_CN: readonly string[] = [
  "一万", "二万", "三万", "四万", "五万", "六万", "七万", "八万", "九万",
  "一筒", "二筒", "三筒", "四筒", "五筒", "六筒", "七筒", "八筒", "九筒",
  "一索", "二索", "三索", "四索", "五索", "六索", "七索", "八索", "九索",
  "东", "南", "西", "北", "白", "发", "中",
] as const;

const MAHJONG_NAME_TO_IDX = new Map<string, number>(MAHJONG_TILE_NAMES.map((n, i) => [n, i]));
const MAHJONG_CN_TO_IDX = new Map<string, number>(MAHJONG_TILE_CN.map((cn, i) => [cn, i]));

/**
 * Exact Mahjong Shanten calculator (Regular 4-meld + 1-pair DFS + Seven Pairs 七对子).
 * Returns:
 *   -1 => Complete winning hand (Agari / 和牌)
 *    0 => Tenpai (听牌)
 *  1..6 => Exact shanten distance to Tenpai
 */
export function calculateMahjongShanten(
  rawCounts: readonly number[],
  openMeldCount = 0,
): number {
  const counts = Int8Array.from(rawCounts);
  const meldsNeeded = Math.max(0, MAHJONG_REQUIRED_MELDS - openMeldCount);
  let bestRegular = MAHJONG_OPEN_BASE_SHANTEN - 2 * openMeldCount;

  const evalSuitAndHonors = (
    idx: number,
    melds: number,
    taatsu: number,
    hasPair: number,
  ): void => {
    while (idx < MAHJONG_TILE_TYPES && counts[idx]! === 0) idx += 1;
    if (idx >= MAHJONG_TILE_TYPES) {
      const cappedTaatsu = Math.min(taatsu, meldsNeeded - melds);
      const sh = MAHJONG_OPEN_BASE_SHANTEN - 2 * (openMeldCount + melds) - cappedTaatsu - hasPair;
      if (sh < bestRegular) bestRegular = sh;
      return;
    }

    const remainingTiles = counts.reduce((acc, v, i) => (i >= idx ? acc + v : acc), 0);
    const maxAdditionalMelds = Math.min(meldsNeeded - melds, Math.floor(remainingTiles / 3));
    const maxTotalMelds = melds + maxAdditionalMelds;
    const lowerBound =
      MAHJONG_OPEN_BASE_SHANTEN - 2 * (openMeldCount + maxTotalMelds) - (meldsNeeded - maxTotalMelds) - 1;
    if (lowerBound >= bestRegular) return;

    const c = counts[idx]!;
    const isSuit = idx < MAHJONG_SUIT_TILE_LIMIT;
    const suitPos = idx % MAHJONG_SUIT_SIZE;

    if (c >= 3 && melds < meldsNeeded) {
      counts[idx] = c - 3;
      evalSuitAndHonors(idx, melds + 1, taatsu, hasPair);
      counts[idx] = c;
    }

    if (isSuit && suitPos <= MAHJONG_SUIT_SEQ_MAX_POS && melds < meldsNeeded && counts[idx + 1]! > 0 && counts[idx + 2]! > 0) {
      counts[idx]! -= 1;
      counts[idx + 1]! -= 1;
      counts[idx + 2]! -= 1;
      evalSuitAndHonors(idx, melds + 1, taatsu, hasPair);
      counts[idx]! += 1;
      counts[idx + 1]! += 1;
      counts[idx + 2]! += 1;
    }

    if (c >= 2) {
      counts[idx] = c - 2;
      if (!hasPair) {
        evalSuitAndHonors(idx, melds, taatsu, 1);
      }
      if (melds + taatsu < meldsNeeded) {
        evalSuitAndHonors(idx, melds, taatsu + 1, hasPair);
      }
      counts[idx] = c;
    }

    if (isSuit && suitPos <= MAHJONG_SUIT_ADJ_MAX_POS && melds + taatsu < meldsNeeded && counts[idx + 1]! > 0) {
      counts[idx]! -= 1;
      counts[idx + 1]! -= 1;
      evalSuitAndHonors(idx, melds, taatsu + 1, hasPair);
      counts[idx]! += 1;
      counts[idx + 1]! += 1;
    }

    if (isSuit && suitPos <= MAHJONG_SUIT_SEQ_MAX_POS && melds + taatsu < meldsNeeded && counts[idx + 2]! > 0) {
      counts[idx]! -= 1;
      counts[idx + 2]! -= 1;
      evalSuitAndHonors(idx, melds, taatsu + 1, hasPair);
      counts[idx]! += 1;
      counts[idx + 2]! += 1;
    }

    const saved = counts[idx]!;
    counts[idx] = 0;
    evalSuitAndHonors(idx + 1, melds, taatsu, hasPair);
    counts[idx] = saved;
  };

  evalSuitAndHonors(0, 0, 0, 0);

  if (openMeldCount === 0) {
    let pairs = 0;
    let kinds = 0;
    for (let i = 0; i < MAHJONG_TILE_TYPES; i += 1) {
      if (rawCounts[i]! >= 1) kinds += 1;
      if (rawCounts[i]! >= 2) pairs += 1;
    }
    const chiitoi = MAHJONG_CHIITOI_BASE_SHANTEN - pairs + Math.max(0, MAHJONG_CHIITOI_TARGET_KINDS - kinds);
    return Math.min(bestRegular, chiitoi);
  }
  return bestRegular;
}

export function tilesToCounts(tiles: readonly number[]): number[] {
  const counts = new Array<number>(MAHJONG_TILE_TYPES).fill(0);
  for (const t of tiles) {
    if (t >= 0 && t < MAHJONG_TILE_TYPES) counts[t]! += 1;
  }
  return counts;
}

export function findMahjongWaits(hand13: readonly number[], openMeldCount = 0): number[] {
  const counts = tilesToCounts(hand13);
  const waits: number[] = [];
  for (let t = 0; t < MAHJONG_TILE_TYPES; t += 1) {
    if (counts[t]! >= MAHJONG_COPIES_PER_TILE) continue;
    counts[t]! += 1;
    if (calculateMahjongShanten(counts, openMeldCount) === -1) {
      waits.push(t);
    }
    counts[t]! -= 1;
  }
  return waits;
}

export interface MahjongDiscardEvaluation {
  tile: number;
  tileName: string;
  tileCn: string;
  shantenAfter: number;
  ukeire: number;
  shapeScore: number;
}

/**
 * Evaluates every distinct tile in a 14-tile (or post-call) hand for exact post-discard
 * shanten, remaining unseen ukeire (进张数), and Pinfu / middle-tile shape retention.
 */
export function evaluateMahjongDiscards(
  handTiles: readonly number[],
  openMeldCount: number,
  visibleCounts: readonly number[],
): MahjongDiscardEvaluation[] {
  const counts = tilesToCounts(handTiles);
  const seen = new Set<number>();
  const evals: MahjongDiscardEvaluation[] = [];

  for (const t of handTiles) {
    if (seen.has(t)) continue;
    seen.add(t);
    counts[t]! -= 1;
    const shAfter = calculateMahjongShanten(counts, openMeldCount);
    let ukeire = 0;
    for (let d = 0; d < MAHJONG_TILE_TYPES; d += 1) {
      const rem = Math.max(0, MAHJONG_COPIES_PER_TILE - (visibleCounts[d] ?? 0));
      if (rem === 0) continue;
      counts[d]! += 1;
      const shNext = calculateMahjongShanten(counts, openMeldCount);
      counts[d]! -= 1;
      if (shNext < shAfter) ukeire += rem;
    }
    counts[t]! += 1;

    const isHonor = t >= MAHJONG_SUIT_TILE_LIMIT;
    const suitPos = t % MAHJONG_SUIT_SIZE;
    const isTerminal = !isHonor && (suitPos === 0 || suitPos === MAHJONG_SUIT_TERMINAL_HIGH_POS);
    let neighborSupport = 0;
    if (!isHonor) {
      if (suitPos > 0 && counts[t - 1]! > 0) neighborSupport += MAHJONG_ADJ_NEIGHBOR_SUPPORT;
      if (suitPos < MAHJONG_SUIT_TERMINAL_HIGH_POS && counts[t + 1]! > 0) {
        neighborSupport += MAHJONG_ADJ_NEIGHBOR_SUPPORT;
      }
      if (suitPos > 1 && counts[t - 2]! > 0) neighborSupport += MAHJONG_GAP_NEIGHBOR_SUPPORT;
      if (suitPos < MAHJONG_SUIT_ADJ_MAX_POS && counts[t + 2]! > 0) {
        neighborSupport += MAHJONG_GAP_NEIGHBOR_SUPPORT;
      }
    }
    const copySupport = counts[t]! >= 2 ? MAHJONG_PAIR_COPY_SUPPORT : 0;
    const basePriority = isHonor
      ? MAHJONG_HONOR_DISCARD_PRIORITY
      : isTerminal
        ? MAHJONG_TERMINAL_DISCARD_PRIORITY
        : 0;
    const discardPriority = basePriority - neighborSupport - copySupport;

    evals.push({
      tile: t,
      tileName: MAHJONG_TILE_NAMES[t]!,
      tileCn: MAHJONG_TILE_CN[t]!,
      shantenAfter: shAfter,
      ukeire,
      shapeScore: discardPriority,
    });
  }

  evals.sort((a, b) => {
    if (a.shantenAfter !== b.shantenAfter) return a.shantenAfter - b.shantenAfter;
    if (b.ukeire !== a.ukeire) return b.ukeire - a.ukeire;
    if (b.shapeScore !== a.shapeScore) return b.shapeScore - a.shapeScore;
    return b.tile - a.tile;
  });
  return evals;
}

export interface MahjongOpenMeld {
  kind: "pon" | "kan" | "ankan";
  tile: number;
  tiles: number[];
}

export interface MahjongGameState {
  seed: number;
  phase: "player_discard" | "call_prompt" | "finished";
  turn: number;
  wallRemaining: number;
  hand: number[];
  openMelds: MahjongOpenMeld[];
  discards: number[][];
  lastDiscard: { seat: number; tile: number } | null;
  availableCalls: {
    tsumo: boolean;
    ron: boolean;
    pon: boolean;
    kan: boolean;
    ankanTile: number | null;
    pass: boolean;
  };
  shanten: number;
  waits: number[];
  initialShanten: number;
  minShanten: number;
  shantenHistory: number[];
  outcome:
    | "playing"
    | "tsumo"
    | "ron"
    | "ryuukyoku_tenpai"
    | "ryuukyoku_noten"
    | "opponent_win";
  yaku: string[];
  score: number;
  telemetry: {
    validDiscards: number;
    illegalActions: number;
    ponCount: number;
    kanCount: number;
    tsumoCount: number;
    ronCount: number;
    passCount: number;
    readStateCalls: number;
  };
}

/** Pure DOM-perceived Mahjong state parsed strictly from `BrowserActionDriver.observe()` (0 JS memory reads). */
export interface MahjongDomPerceivedState {
  phase: "player_discard" | "call_prompt" | "finished";
  turn: number;
  wallRemaining: number;
  outcome: string;
  hand: Array<{ idx: number; rawId: string; tile: number }>;
  openMelds: MahjongOpenMeld[];
  visibleDiscards: number[];
  lastDiscardTile: number | null;
  availableCalls: {
    tsumo: boolean;
    ron: boolean;
    pon: boolean;
    kan: boolean;
    pass: boolean;
  };
  /** Computed independently by the planner from DOM-parsed hand & open melds (never read from JS memory). */
  computedShanten: number;
}

/**
 * Parses Mahjong table state 100% from real DOM nodes & visible text returned by
 * `BrowserActionDriver.observe()`, with ZERO calls to `window.__mahjongReadState()`.
 */
export function parseMahjongStateFromDomObservation(
  obs: ActionChainObservation,
): MahjongDomPerceivedState {
  const text = obs.visibleText || "";
  const phaseMatch = /PHASE:\s*(PLAYER_DISCARD|CALL_PROMPT|FINISHED)/i.exec(text);
  const phaseRaw = (phaseMatch?.[1] || "PLAYER_DISCARD").toLowerCase();
  const phase: MahjongDomPerceivedState["phase"] =
    phaseRaw === "finished"
      ? "finished"
      : phaseRaw === "call_prompt"
        ? "call_prompt"
        : "player_discard";

  const turnMatch = /TURN:\s*(\d+)/i.exec(text);
  const wallMatch = /WALL:\s*(\d+)/i.exec(text);
  const outcomeMatch = /OUTCOME:\s*([A-Z_]+)/i.exec(text);

  // Extract hand tile buttons strictly from DOM AX nodes (`discard-idx-<N>` + tile code in label)
  const hand: Array<{ idx: number; rawId: string; tile: number }> = [];
  const callEnabled = { tsumo: false, ron: false, pon: false, kan: false, pass: false };

  for (const node of obs.axRoots) {
    const rawId = node.id ?? "";
    const tileBtnMatch = /^discard-idx-(\d+)$/.exec(rawId);
    if (tileBtnMatch) {
      const idx = Number(tileBtnMatch[1]);
      const codeMatch = /\b([1-9][mps]|[1-7]z)\b/.exec(node.label ?? "");
      const tile = codeMatch?.[1] !== undefined ? MAHJONG_NAME_TO_IDX.get(codeMatch[1]) : undefined;
      if (tile !== undefined) {
        hand.push({ idx, rawId, tile });
      }
      continue;
    }
    if (rawId === "mj-tsumo") callEnabled.tsumo = node.enabled !== false;
    else if (rawId === "mj-ron") callEnabled.ron = node.enabled !== false;
    else if (rawId === "mj-pon") callEnabled.pon = node.enabled !== false;
    else if (rawId === "mj-kan") callEnabled.kan = node.enabled !== false;
    else if (rawId === "mj-pass") callEnabled.pass = node.enabled !== false;
  }
  hand.sort((a, b) => a.idx - b.idx);

  // Parse open melds from rendered meld chips: e.g. "PON: 东东东 [1z]"
  const openMelds: MahjongOpenMeld[] = [];
  for (const m of text.matchAll(/\b(PON|KAN|ANKAN):\s*[^\[]+\[([1-9][mps]|[1-7]z)\]/gi)) {
    const kind = m[1]!.toLowerCase() as "pon" | "kan" | "ankan";
    const tile = MAHJONG_NAME_TO_IDX.get(m[2]!);
    if (tile !== undefined) {
      const count = kind === "pon" ? 3 : 4;
      openMelds.push({ kind, tile, tiles: new Array<number>(count).fill(tile) });
    }
  }

  // Parse visible discard river tiles from rendered seat rows
  const visibleDiscards: number[] = [];
  const riverSection = /(?:自家[\s\S]*?)(?=牌局信息|自摸和牌|$)/.exec(text)?.[0] ?? "";
  for (const token of riverSection.matchAll(/(一万|二万|三万|四万|五万|六万|七万|八万|九万|一筒|二筒|三筒|四筒|五筒|六筒|七筒|八筒|九筒|一索|二索|三索|四索|五索|六索|七索|八索|九索|东|南|西|北|白|发|中)/g)) {
    const tile = MAHJONG_CN_TO_IDX.get(token[1]!);
    if (tile !== undefined) visibleDiscards.push(tile);
  }

  // Parse last discard from rendered `#mj-last` text: "最新舍牌：座位1 打出 三万 (3m)"
  let lastDiscardTile: number | null = null;
  const lastMatch = /最新舍牌：[^()]*\(([1-9][mps]|[1-7]z)\)/.exec(text);
  if (lastMatch?.[1]) {
    lastDiscardTile = MAHJONG_NAME_TO_IDX.get(lastMatch[1]) ?? null;
  }

  const handTiles = hand.map((h) => h.tile);
  const computedShanten =
    handTiles.length > 0 ? calculateMahjongShanten(tilesToCounts(handTiles), openMelds.length) : 6;

  return {
    phase,
    turn: turnMatch ? Number(turnMatch[1]) : 1,
    wallRemaining: wallMatch ? Number(wallMatch[1]) : 0,
    outcome: (outcomeMatch?.[1] || "PLAYING").toLowerCase(),
    hand,
    openMelds,
    visibleDiscards,
    lastDiscardTile,
    availableCalls: callEnabled,
    computedShanten,
  };
}

function buildMahjongHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>雀台策略 · Real 14-Tile Mahjong Arena</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0; padding: 0; background: #0b2419; color: #f8fafc;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    #table {
      width: 1080px; margin: 14px auto; padding: 14px;
      background: radial-gradient(circle at 50% 45%, #166534 0%, #0f3d23 78%, #0a2917 100%);
      border: 3px solid #ca8a04; border-radius: 14px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
    }
    #top-bar {
      display: flex; justify-content: space-between; align-items: center;
      padding: 8px 12px; background: rgba(6, 24, 15, 0.72); border-radius: 8px;
      margin-bottom: 12px; font-size: 13px;
    }
    .badge {
      display: inline-block; padding: 3px 9px; border-radius: 6px;
      background: #14532d; border: 1px solid #22c55e; margin-right: 8px;
      font-family: ui-monospace, SFMono-Regular, monospace;
    }
    #center-board {
      display: grid; grid-template-columns: 1fr 320px; gap: 14px; margin-bottom: 14px;
    }
    #river-box {
      background: rgba(6, 24, 15, 0.45); border: 1px solid rgba(250, 204, 21, 0.35);
      border-radius: 10px; padding: 10px; min-height: 230px;
    }
    #felt-canvas {
      display: block; width: 100%; height: 86px; border-radius: 6px; margin-bottom: 8px;
    }
    .river-row { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; align-items: center; }
    .river-label { width: 54px; font-size: 11px; color: #bbf7d0; }
    .mini-tile {
      display: inline-flex; align-items: center; justify-content: center;
      width: 30px; height: 34px; border-radius: 4px; background: #fefce8; color: #1e293b;
      border: 1px solid #ca8a04; font-size: 11px; font-weight: 700;
    }
    .suit-m { color: #b91c1c; }
    .suit-p { color: #1d4ed8; }
    .suit-s { color: #15803d; }
    .suit-z { color: #334155; }
    #info-panel {
      background: rgba(6, 24, 15, 0.65); border: 1px solid rgba(250, 204, 21, 0.35);
      border-radius: 10px; padding: 12px; font-size: 13px; line-height: 1.55;
    }
    #call-bar {
      display: flex; gap: 10px; align-items: center; min-height: 44px;
      margin-bottom: 12px; padding: 6px 10px;
      background: rgba(15, 23, 42, 0.55); border-radius: 8px;
    }
    .call-btn {
      padding: 8px 18px; border-radius: 7px; border: 1px solid #facc15;
      background: #b91c1c; color: #ffffff; font-weight: 700; font-size: 14px; cursor: pointer;
    }
    .call-btn.secondary { background: #1e3a8a; border-color: #60a5fa; }
    .call-btn.pass { background: #334155; border-color: #94a3b8; }
    .call-btn:disabled { opacity: 0.32; cursor: not-allowed; }
    #melds-row {
      display: flex; gap: 10px; margin-bottom: 10px; min-height: 36px; align-items: center;
    }
    .meld-chip {
      padding: 4px 10px; border-radius: 6px; background: rgba(254, 252, 232, 0.14);
      border: 1px solid #facc15; font-size: 12px; color: #fef08a;
    }
    #hand-row {
      display: flex; gap: 7px; flex-wrap: nowrap; align-items: flex-end;
      padding: 12px; background: rgba(6, 24, 15, 0.72); border-radius: 10px;
      min-height: 112px;
    }
    .tile-btn {
      width: 64px; height: 86px; border-radius: 8px;
      background: linear-gradient(180deg, #ffffff 0%, #fef9c3 100%);
      border: 2px solid #d97706; box-shadow: 0 4px 0 #92400e;
      cursor: pointer; display: flex; flex-direction: column;
      align-items: center; justify-content: center; padding: 4px;
      transition: transform 80ms ease;
    }
    .tile-btn:hover { transform: translateY(-4px); }
    .tile-btn.drawn { margin-left: 12px; border-color: #e11d48; }
    .tile-btn .cn { font-size: 18px; font-weight: 800; line-height: 1.2; }
    .tile-btn .code { font-size: 11px; color: #64748b; font-family: monospace; margin-top: 4px; }
    #settlement {
      margin-top: 10px; padding: 10px 14px; border-radius: 8px;
      background: rgba(20, 83, 45, 0.85); border: 1px solid #4ade80;
      font-size: 14px; display: none;
    }
  </style>
</head>
<body>
  <div id="table">
    <div id="top-bar">
      <div>
        <span class="badge" id="mj-seed">SEED: 101</span>
        <span class="badge" id="mj-turn">TURN: 1</span>
        <span class="badge" id="mj-wall">WALL: 70</span>
      </div>
      <div>
        <span class="badge" id="mj-phase">PHASE: PLAYER_DISCARD</span>
        <span class="badge" id="mj-outcome">OUTCOME: PLAYING</span>
      </div>
    </div>

    <div id="center-board">
      <div id="river-box">
        <canvas id="felt-canvas" width="700" height="86"></canvas>
        <div id="rivers"></div>
      </div>
      <div id="info-panel">
        <div><strong>牌局信息</strong></div>
        <div id="mj-last">最新舍牌：无</div>
        <div id="mj-stats">有效出牌：0 | 非法点击：0</div>
        <div id="mj-calls-stat">副露：碰 0 / 杠 0 | 和牌：自摸 0 / 荣和 0</div>
      </div>
    </div>

    <div id="call-bar">
      <button id="btn-tsumo" data-action="tsumo" data-action-id="mj-tsumo" class="call-btn" type="button" disabled>自摸和牌</button>
      <button id="btn-ron" data-action="ron" data-action-id="mj-ron" class="call-btn" type="button" disabled>荣和</button>
      <button id="btn-pon" data-action="pon" data-action-id="mj-pon" class="call-btn secondary" type="button" disabled>碰</button>
      <button id="btn-kan" data-action="kan" data-action-id="mj-kan" class="call-btn secondary" type="button" disabled>杠</button>
      <button id="btn-pass" data-action="pass" data-action-id="mj-pass" class="call-btn pass" type="button" disabled>跳过</button>
    </div>

    <div id="melds-row"></div>
    <div id="hand-row"></div>
    <div id="settlement"></div>
  </div>
  <script>
    (function () {
      const NAMES = ${JSON.stringify(MAHJONG_TILE_NAMES)};
      const CN = ${JSON.stringify(MAHJONG_TILE_CN)};
      const felt = document.getElementById('felt-canvas');
      const fctx = felt.getContext('2d');

      function mulberry32(seed) {
        let a = seed >>> 0;
        return function () {
          a = (a + 0x6d2b79f5) >>> 0;
          let t = Math.imul(a ^ (a >>> 15), 1 | a);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
      }

      function suitClass(t) {
        if (t < 9) return 'suit-m';
        if (t < 18) return 'suit-p';
        if (t < 27) return 'suit-s';
        return 'suit-z';
      }

      function tilesToCounts(arr) {
        const c = new Int8Array(34);
        for (let i = 0; i < arr.length; i++) c[arr[i]]++;
        return c;
      }

      function calcShanten(rawCounts, openMeldCount) {
        const counts = Int8Array.from(rawCounts);
        const meldsNeeded = Math.max(0, 4 - openMeldCount);
        let best = 8 - 2 * openMeldCount;

        function dfs(idx, melds, taatsu, hasPair) {
          while (idx < 34 && counts[idx] === 0) idx++;
          if (idx >= 34) {
            const ct = Math.min(taatsu, meldsNeeded - melds);
            const sh = 8 - 2 * (openMeldCount + melds) - ct - hasPair;
            if (sh < best) best = sh;
            return;
          }
          let rem = 0;
          for (let i = idx; i < 34; i++) rem += counts[i];
          const maxAdd = Math.min(meldsNeeded - melds, Math.floor(rem / 3));
          const maxM = melds + maxAdd;
          const lb = 8 - 2 * (openMeldCount + maxM) - (meldsNeeded - maxM) - 1;
          if (lb >= best) return;

          const c = counts[idx];
          const isSuit = idx < 27;
          const pos = idx % 9;

          if (c >= 3 && melds < meldsNeeded) {
            counts[idx] = c - 3;
            dfs(idx, melds + 1, taatsu, hasPair);
            counts[idx] = c;
          }
          if (isSuit && pos <= 6 && melds < meldsNeeded && counts[idx + 1] > 0 && counts[idx + 2] > 0) {
            counts[idx]--; counts[idx + 1]--; counts[idx + 2]--;
            dfs(idx, melds + 1, taatsu, hasPair);
            counts[idx]++; counts[idx + 1]++; counts[idx + 2]++;
          }
          if (c >= 2) {
            counts[idx] = c - 2;
            if (!hasPair) dfs(idx, melds, taatsu, 1);
            if (melds + taatsu < meldsNeeded) dfs(idx, melds, taatsu + 1, hasPair);
            counts[idx] = c;
          }
          if (isSuit && pos <= 7 && melds + taatsu < meldsNeeded && counts[idx + 1] > 0) {
            counts[idx]--; counts[idx + 1]--;
            dfs(idx, melds, taatsu + 1, hasPair);
            counts[idx]++; counts[idx + 1]++;
          }
          if (isSuit && pos <= 6 && melds + taatsu < meldsNeeded && counts[idx + 2] > 0) {
            counts[idx]--; counts[idx + 2]--;
            dfs(idx, melds, taatsu + 1, hasPair);
            counts[idx]++; counts[idx + 2]++;
          }
          const sv = counts[idx];
          counts[idx] = 0;
          dfs(idx + 1, melds, taatsu, hasPair);
          counts[idx] = sv;
        }
        dfs(0, 0, 0, 0);

        if (openMeldCount === 0) {
          let pairs = 0, kinds = 0;
          for (let i = 0; i < 34; i++) {
            if (rawCounts[i] >= 1) kinds++;
            if (rawCounts[i] >= 2) pairs++;
          }
          const chiitoi = 6 - pairs + Math.max(0, 7 - kinds);
          if (chiitoi < best) best = chiitoi;
        }
        return best;
      }

      function findWaits(hand13, openMeldCount) {
        const c = tilesToCounts(hand13);
        const w = [];
        for (let t = 0; t < 34; t++) {
          if (c[t] >= 4) continue;
          c[t]++;
          if (calcShanten(c, openMeldCount) === -1) w.push(t);
          c[t]--;
        }
        return w;
      }

      function computeYaku(handAll, openMelds, isTsumo) {
        const yaku = [];
        if (openMelds.length === 0 && isTsumo) yaku.push('门前清自摸和');
        const allTiles = handAll.concat(openMelds.flatMap((m) => m.tiles));
        const isTanyao = allTiles.every((t) => t < 27 && (t % 9) !== 0 && (t % 9) !== 8);
        if (isTanyao) yaku.push('断幺九');
        const hasYakuhai = openMelds.some((m) => m.tile >= 31 || m.tile === 27);
        const c = tilesToCounts(handAll);
        const closedYakuhai = [27, 31, 32, 33].some((t) => c[t] >= 3);
        if (hasYakuhai || closedYakuhai) yaku.push('役牌');
        if (openMelds.length === 0) {
          let pairs = 0;
          for (let i = 0; i < 34; i++) if (c[i] === 2) pairs++;
          if (pairs === 7) yaku.push('七对子');
        }
        if (yaku.length === 0) yaku.push(isTsumo ? '自摸平和' : '平和荣和');
        return yaku;
      }

      let G = null;

      function startGame(seed) {
        const rng = mulberry32(seed || 101);
        const deck = [];
        for (let t = 0; t < 34; t++) {
          for (let k = 0; k < 4; k++) deck.push(t);
        }
        for (let i = deck.length - 1; i > 0; i--) {
          const j = Math.floor(rng() * (i + 1));
          const tmp = deck[i]; deck[i] = deck[j]; deck[j] = tmp;
        }

        const hands = [[], [], [], []];
        for (let r = 0; r < 13; r++) {
          for (let s = 0; s < 4; s++) hands[s].push(deck.pop());
        }
        hands[0].sort((a, b) => a - b);
        hands[0].push(deck.pop());
        for (let s = 1; s < 4; s++) hands[s].sort((a, b) => a - b);

        const initSh = calcShanten(tilesToCounts(hands[0]), 0);
        G = {
          seed: seed || 101,
          phase: 'player_discard',
          turn: 1,
          wall: deck,
          hands,
          openMelds: [],
          discards: [[], [], [], []],
          lastDiscard: null,
          pendingCallSeat: 0,
          initialShanten: initSh,
          minShanten: initSh,
          shantenHistory: [initSh],
          outcome: 'playing',
          yaku: [],
          score: 0,
          telemetry: {
            validDiscards: 0,
            illegalActions: 0,
            ponCount: 0,
            kanCount: 0,
            tsumoCount: 0,
            ronCount: 0,
            passCount: 0,
            readStateCalls: 0,
          },
        };
        renderTable();
      }

      function computeAvailableCalls() {
        const empty = { tsumo: false, ron: false, pon: false, kan: false, ankanTile: null, pass: false };
        if (!G || G.outcome !== 'playing') return empty;
        const c = tilesToCounts(G.hands[0]);
        const openN = G.openMelds.length;
        if (G.phase === 'player_discard') {
          const tsumo = calcShanten(c, openN) === -1;
          let ankanTile = null;
          if (G.wall.length > 0) {
            for (let t = 0; t < 34; t++) {
              if (c[t] === 4) { ankanTile = t; break; }
            }
          }
          return { tsumo, ron: false, pon: false, kan: ankanTile !== null, ankanTile, pass: false };
        }
        if (G.phase === 'call_prompt' && G.lastDiscard) {
          const dt = G.lastDiscard.tile;
          const testC = Int8Array.from(c);
          testC[dt]++;
          const ron = calcShanten(testC, openN) === -1;
          const pon = c[dt] >= 2;
          const kan = c[dt] >= 3 && G.wall.length > 0;
          return { tsumo: false, ron, pon, kan, ankanTile: null, pass: ron || pon || kan };
        }
        return empty;
      }

      function currentShanten() {
        if (!G) return 6;
        return calcShanten(tilesToCounts(G.hands[0]), G.openMelds.length);
      }

      function recordShanten() {
        const sh = currentShanten();
        if (sh < G.minShanten) G.minShanten = sh;
        G.shantenHistory.push(sh);
      }

      function finishRyuukyoku() {
        const waits = findWaits(G.hands[0].slice(0, 13 - G.openMelds.length * 3), G.openMelds.length);
        G.phase = 'finished';
        if (waits.length > 0) {
          G.outcome = 'ryuukyoku_tenpai';
          G.score = 1500;
          G.yaku = ['流局听牌'];
        } else {
          G.outcome = 'ryuukyoku_noten';
          G.score = 0;
          G.yaku = ['流局未听'];
        }
        renderTable();
      }

      function chooseOpponentDiscard(hand) {
        const c = tilesToCounts(hand);
        let bestTile = hand[hand.length - 1];
        let bestScore = -1e9;
        for (const t of hand) {
          const isHonor = t >= 27;
          const pos = t % 9;
          const isTerm = !isHonor && (pos === 0 || pos === 8);
          let support = (c[t] - 1) * 3;
          if (!isHonor) {
            if (pos > 0 && c[t - 1] > 0) support += 2;
            if (pos < 8 && c[t + 1] > 0) support += 2;
          }
          const discardScore = (isHonor ? 6 : isTerm ? 3 : 0) - support;
          if (discardScore > bestScore) { bestScore = discardScore; bestTile = t; }
        }
        return bestTile;
      }

      function advanceOpponentsFrom(startSeat) {
        for (let s = startSeat; s <= 3; s++) {
          if (G.wall.length === 0) {
            finishRyuukyoku();
            return;
          }
          const drawn = G.wall.pop();
          G.hands[s].push(drawn);
          const disc = chooseOpponentDiscard(G.hands[s]);
          const idx = G.hands[s].indexOf(disc);
          G.hands[s].splice(idx, 1);
          G.hands[s].sort((a, b) => a - b);
          G.discards[s].push(disc);
          G.lastDiscard = { seat: s, tile: disc };

          const pCounts = tilesToCounts(G.hands[0]);
          const testC = Int8Array.from(pCounts);
          testC[disc]++;
          const canRon = calcShanten(testC, G.openMelds.length) === -1;
          const canPon = pCounts[disc] >= 2;
          const canKan = pCounts[disc] >= 3 && G.wall.length > 0;
          if (canRon || canPon || canKan) {
            G.phase = 'call_prompt';
            G.pendingCallSeat = s;
            renderTable();
            return;
          }
        }

        if (G.wall.length === 0) {
          finishRyuukyoku();
          return;
        }
        G.hands[0].sort((a, b) => a - b);
        G.hands[0].push(G.wall.pop());
        G.turn += 1;
        G.phase = 'player_discard';
        recordShanten();
        renderTable();
      }

      function handleDiscard(tileIdx) {
        if (!G || G.outcome !== 'playing' || G.phase !== 'player_discard') {
          if (G) G.telemetry.illegalActions += 1;
          renderTable();
          return;
        }
        if (tileIdx < 0 || tileIdx >= G.hands[0].length) {
          G.telemetry.illegalActions += 1;
          renderTable();
          return;
        }
        const tile = G.hands[0].splice(tileIdx, 1)[0];
        G.hands[0].sort((a, b) => a - b);
        G.discards[0].push(tile);
        G.lastDiscard = { seat: 0, tile };
        G.telemetry.validDiscards += 1;
        recordShanten();
        advanceOpponentsFrom(1);
      }

      function handleCall(action) {
        if (!G || G.outcome !== 'playing') {
          if (G) G.telemetry.illegalActions += 1;
          return;
        }
        const avail = computeAvailableCalls();
        if (action === 'tsumo') {
          if (!avail.tsumo) { G.telemetry.illegalActions += 1; renderTable(); return; }
          G.telemetry.tsumoCount += 1;
          G.outcome = 'tsumo';
          G.phase = 'finished';
          G.yaku = computeYaku(G.hands[0], G.openMelds, true);
          G.score = 2000 * Math.max(1, G.yaku.length) + 1000;
          G.minShanten = -1;
          renderTable();
          return;
        }
        if (action === 'ron') {
          if (!avail.ron || !G.lastDiscard) { G.telemetry.illegalActions += 1; renderTable(); return; }
          G.hands[0].push(G.lastDiscard.tile);
          G.telemetry.ronCount += 1;
          G.outcome = 'ron';
          G.phase = 'finished';
          G.yaku = computeYaku(G.hands[0], G.openMelds, false);
          G.score = 2000 * Math.max(1, G.yaku.length);
          G.minShanten = -1;
          renderTable();
          return;
        }
        if (action === 'pon') {
          if (!avail.pon || !G.lastDiscard) { G.telemetry.illegalActions += 1; renderTable(); return; }
          const t = G.lastDiscard.tile;
          for (let r = 0; r < 2; r++) {
            const idx = G.hands[0].indexOf(t);
            if (idx >= 0) G.hands[0].splice(idx, 1);
          }
          G.openMelds.push({ kind: 'pon', tile: t, tiles: [t, t, t] });
          G.telemetry.ponCount += 1;
          G.phase = 'player_discard';
          G.turn += 1;
          recordShanten();
          renderTable();
          return;
        }
        if (action === 'kan') {
          if (!avail.kan) { G.telemetry.illegalActions += 1; renderTable(); return; }
          if (G.phase === 'player_discard' && avail.ankanTile !== null) {
            const t = avail.ankanTile;
            for (let r = 0; r < 4; r++) {
              const idx = G.hands[0].indexOf(t);
              if (idx >= 0) G.hands[0].splice(idx, 1);
            }
            G.openMelds.push({ kind: 'ankan', tile: t, tiles: [t, t, t, t] });
          } else if (G.phase === 'call_prompt' && G.lastDiscard) {
            const t = G.lastDiscard.tile;
            for (let r = 0; r < 3; r++) {
              const idx = G.hands[0].indexOf(t);
              if (idx >= 0) G.hands[0].splice(idx, 1);
            }
            G.openMelds.push({ kind: 'kan', tile: t, tiles: [t, t, t, t] });
          } else {
            G.telemetry.illegalActions += 1;
            renderTable();
            return;
          }
          G.telemetry.kanCount += 1;
          if (G.wall.length === 0) { finishRyuukyoku(); return; }
          G.hands[0].push(G.wall.pop());
          G.phase = 'player_discard';
          G.turn += 1;
          recordShanten();
          renderTable();
          return;
        }
        if (action === 'pass') {
          if (!avail.pass) { G.telemetry.illegalActions += 1; renderTable(); return; }
          G.telemetry.passCount += 1;
          const nextSeat = G.pendingCallSeat + 1;
          advanceOpponentsFrom(nextSeat);
        }
      }

      function renderFeltBanner() {
        fctx.fillStyle = '#0d3b22';
        fctx.fillRect(0, 0, felt.width, felt.height);
        fctx.strokeStyle = '#ca8a04';
        fctx.lineWidth = 2;
        fctx.strokeRect(4, 4, felt.width - 8, felt.height - 8);
        fctx.fillStyle = '#fef08a';
        fctx.font = 'bold 18px sans-serif';
        fctx.fillText('雀台对局  SEED ' + G.seed + '  |  第 ' + G.turn + ' 巡  |  余牌 ' + G.wall.length, 18, 34);
        fctx.fillStyle = '#bae6fd';
        fctx.font = 'bold 14px monospace';
        fctx.fillText('PHASE: ' + G.phase.toUpperCase() + '  |  OUTCOME: ' + G.outcome.toUpperCase(), 18, 64);
      }

      function renderTable() {
        const avail = computeAvailableCalls();

        document.getElementById('mj-seed').textContent = 'SEED: ' + G.seed;
        document.getElementById('mj-turn').textContent = 'TURN: ' + G.turn;
        document.getElementById('mj-wall').textContent = 'WALL: ' + G.wall.length;
        document.getElementById('mj-phase').textContent = 'PHASE: ' + G.phase.toUpperCase();
        document.getElementById('mj-outcome').textContent = 'OUTCOME: ' + G.outcome.toUpperCase();

        document.getElementById('mj-last').textContent = G.lastDiscard
          ? '最新舍牌：座位' + G.lastDiscard.seat + ' 打出 ' + CN[G.lastDiscard.tile] + ' (' + NAMES[G.lastDiscard.tile] + ')'
          : '最新舍牌：无';
        document.getElementById('mj-stats').textContent =
          '有效出牌：' + G.telemetry.validDiscards + ' | 非法点击：' + G.telemetry.illegalActions;
        document.getElementById('mj-calls-stat').textContent =
          '副露：碰 ' + G.telemetry.ponCount + ' / 杠 ' + G.telemetry.kanCount +
          ' | 和牌：自摸 ' + G.telemetry.tsumoCount + ' / 荣和 ' + G.telemetry.ronCount;

        renderFeltBanner();

        const riversEl = document.getElementById('rivers');
        riversEl.innerHTML = '';
        const seatNames = ['自家', '下家', '对家', '上家'];
        for (let s = 0; s < 4; s++) {
          const row = document.createElement('div');
          row.className = 'river-row';
          const lbl = document.createElement('span');
          lbl.className = 'river-label';
          lbl.textContent = seatNames[s];
          row.appendChild(lbl);
          for (const t of G.discards[s].slice(-14)) {
            const chip = document.createElement('span');
            chip.className = 'mini-tile ' + suitClass(t);
            chip.textContent = CN[t];
            row.appendChild(chip);
          }
          riversEl.appendChild(row);
        }

        document.getElementById('btn-tsumo').disabled = !avail.tsumo;
        document.getElementById('btn-ron').disabled = !avail.ron;
        document.getElementById('btn-pon').disabled = !avail.pon;
        document.getElementById('btn-kan').disabled = !avail.kan;
        document.getElementById('btn-pass').disabled = !avail.pass;

        const meldsEl = document.getElementById('melds-row');
        meldsEl.innerHTML = '';
        for (const m of G.openMelds) {
          const chip = document.createElement('span');
          chip.className = 'meld-chip';
          chip.textContent = m.kind.toUpperCase() + ': ' + m.tiles.map((t) => CN[t]).join('') + ' [' + NAMES[m.tile] + ']';
          meldsEl.appendChild(chip);
        }

        const handEl = document.getElementById('hand-row');
        handEl.innerHTML = '';
        const hand = G.hands[0];
        for (let i = 0; i < hand.length; i++) {
          const t = hand[i];
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'tile-btn ' + suitClass(t) + (i === hand.length - 1 && G.phase === 'player_discard' ? ' drawn' : '');
          btn.dataset.action = 'discard';
          btn.dataset.tileIdx = String(i);
          btn.dataset.tileId = 'tile-' + i;
          btn.dataset.actionId = 'discard-idx-' + i;
          btn.disabled = G.phase !== 'player_discard' || G.outcome !== 'playing';
          btn.setAttribute('aria-label', '打出 ' + CN[t] + ' ' + NAMES[t] + ' #' + i);
          btn.innerHTML = '<span class="cn">' + CN[t] + '</span><span class="code">' + NAMES[t] + '</span>';
          btn.addEventListener('click', () => handleDiscard(i));
          handEl.appendChild(btn);
        }

        const settleEl = document.getElementById('settlement');
        if (G.phase === 'finished') {
          settleEl.style.display = 'block';
          settleEl.textContent = '牌局结算：' + G.outcome.toUpperCase() + ' | 役种：' + G.yaku.join(' / ') + ' | 得点：' + G.score;
        } else {
          settleEl.style.display = 'none';
        }
      }

      document.getElementById('btn-tsumo').addEventListener('click', () => handleCall('tsumo'));
      document.getElementById('btn-ron').addEventListener('click', () => handleCall('ron'));
      document.getElementById('btn-pon').addEventListener('click', () => handleCall('pon'));
      document.getElementById('btn-kan').addEventListener('click', () => handleCall('kan'));
      document.getElementById('btn-pass').addEventListener('click', () => handleCall('pass'));

      window.__mahjongStart = function (seed) {
        startGame(seed);
        return true;
      };

      window.__mahjongReadState = function () {
        G.telemetry.readStateCalls += 1;
        const sh = currentShanten();
        const handForWait = G.hands[0].length % 3 === 1 ? G.hands[0] : G.hands[0].slice(0, G.hands[0].length - 1);
        return {
          seed: G.seed,
          phase: G.phase,
          turn: G.turn,
          wallRemaining: G.wall.length,
          hand: G.hands[0].slice(),
          openMelds: G.openMelds.map((m) => ({ kind: m.kind, tile: m.tile, tiles: m.tiles.slice() })),
          discards: G.discards.map((r) => r.slice()),
          lastDiscard: G.lastDiscard ? { ...G.lastDiscard } : null,
          availableCalls: computeAvailableCalls(),
          shanten: sh,
          waits: sh === 0 ? findWaits(handForWait, G.openMelds.length) : [],
          initialShanten: G.initialShanten,
          minShanten: G.minShanten,
          shantenHistory: G.shantenHistory.slice(),
          outcome: G.outcome,
          yaku: G.yaku.slice(),
          score: G.score,
          telemetry: { ...G.telemetry },
        };
      };

      startGame(101);
    })();
  </script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Game B: Pure DOM-Perception Upper-Tier Short-Horizon Tactical Planner
// ---------------------------------------------------------------------------

export function summarizeMahjongDomStateForPlanner(state: MahjongDomPerceivedState): string {
  const handStr = state.hand.map((h) => `${MAHJONG_TILE_CN[h.tile]}(${MAHJONG_TILE_NAMES[h.tile]})`).join(" ");
  const calls = Object.entries(state.availableCalls)
    .filter(([, v]) => Boolean(v))
    .map(([k]) => k)
    .join(", ");
  return [
    `Turn=${state.turn} Wall=${state.wallRemaining} Phase=${state.phase} ComputedShanten=${state.computedShanten}`,
    `Hand(${state.hand.length}): ${handStr}`,
    `OpenMelds(${state.openMelds.length}): ${state.openMelds.map((m) => `${m.kind}:${MAHJONG_TILE_NAMES[m.tile]}`).join(" ") || "none"}`,
    `AvailableCalls: ${calls || "discard"}`,
  ].join("\n");
}

function buildVisibleTileCountsFromDom(state: MahjongDomPerceivedState): number[] {
  const vis = new Array<number>(MAHJONG_TILE_TYPES).fill(0);
  for (const h of state.hand) vis[h.tile]! += 1;
  for (const m of state.openMelds) {
    for (const t of m.tiles) vis[t]! += 1;
  }
  for (const t of state.visibleDiscards) vis[t]! += 1;
  return vis;
}

/**
 * Pure DOM-Observation Short-Horizon Strategy Planner for Mahjong.
 * Consumes ONLY `MahjongDomPerceivedState` parsed from `BrowserActionDriver.observe()`,
 * computes shanten/ukeire independently, and always supplies >= 2 candidate actions.
 */
export class MahjongDomTacticalPlanner implements ShortHorizonPlanner<MahjongDomPerceivedState> {
  readonly name = "mahjong-dom-shanten-ukeire-planner";

  async plan(input: TacticalPlanInput<MahjongDomPerceivedState>): Promise<ShortHorizonTacticalGoal> {
    const startedAt = performance.now();
    const { state } = input;
    const avail = state.availableCalls;
    const handTiles = state.hand.map((h) => h.tile);
    const visCounts = buildVisibleTileCountsFromDom(state);

    // Priority 1: Instant Win (Tsumo or Ron)
    if (avail.tsumo) {
      const evals = evaluateMahjongDiscards(handTiles, state.openMelds.length, visCounts);
      const alt = evals[0];
      const actions: ActionChainActionDef[] = [
        { id: "call_tsumo", kind: "click", label: "自摸和牌", targetMode: "dom_ref" },
        {
          id: alt ? `discard_${alt.tileName}` : "continue_play",
          kind: "click",
          label: alt ? `放弃自摸改打 ${alt.tileCn}` : "继续出牌",
          targetMode: "dom_ref",
        },
      ];
      return {
        id: "mj_dom_tsumo_win",
        objective: "手牌经独立向听计算已构成和牌形，点击「自摸和牌」直接结算",
        rationale: "computed shanten === -1 on own draw from DOM tiles",
        actions,
        chosenActionId: "call_tsumo",
        targetMatch: { rawId: "mj-tsumo", labelIncludes: "自摸" },
        plannerSource: "strategy",
        plannerMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    }

    if (avail.ron) {
      const actions: ActionChainActionDef[] = [
        { id: "call_ron", kind: "click", label: "荣和对手舍牌", targetMode: "dom_ref" },
        { id: "call_pass", kind: "click", label: "跳过", targetMode: "dom_ref" },
      ];
      return {
        id: "mj_dom_ron_win",
        objective: "对手舍牌使手牌达成和牌形，立即点击「荣和」结算",
        rationale: `ron on ${state.lastDiscardTile !== null ? MAHJONG_TILE_NAMES[state.lastDiscardTile] : "discard"}`,
        actions,
        chosenActionId: "call_ron",
        targetMatch: { rawId: "mj-ron", labelIncludes: "荣和" },
        plannerSource: "strategy",
        plannerMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    }

    // Priority 2: Call Prompt (Pon / Kan / Pass evaluated purely from DOM hand & last discard)
    if (state.phase === "call_prompt" && state.lastDiscardTile !== null) {
      const callTile = state.lastDiscardTile;
      const curShanten = calculateMahjongShanten(tilesToCounts(handTiles), state.openMelds.length);
      let shouldPon = false;
      let shouldKan = false;

      if (avail.kan) {
        const afterKanHand = handTiles.slice();
        for (let r = 0; r < MAHJONG_KAN_TILES_CONSUMED; r += 1) {
          const i = afterKanHand.indexOf(callTile);
          if (i >= 0) afterKanHand.splice(i, 1);
        }
        const shAfterKan = calculateMahjongShanten(tilesToCounts(afterKanHand), state.openMelds.length + 1);
        if (shAfterKan <= curShanten && shAfterKan <= MAHJONG_CALL_MAX_SHANTEN) {
          shouldKan = true;
        }
      }

      if (!shouldKan && avail.pon) {
        const afterPonHand = handTiles.slice();
        for (let r = 0; r < MAHJONG_PON_TILES_CONSUMED; r += 1) {
          const i = afterPonHand.indexOf(callTile);
          if (i >= 0) afterPonHand.splice(i, 1);
        }
        const postPonEvals = evaluateMahjongDiscards(afterPonHand, state.openMelds.length + 1, visCounts);
        const bestPostPon = postPonEvals[0];
        const isYakuhai = callTile === MAHJONG_EAST_WIND_TILE || callTile >= MAHJONG_FIRST_DRAGON_TILE;
        if (
          bestPostPon &&
          (bestPostPon.shantenAfter < curShanten || (isYakuhai && bestPostPon.shantenAfter <= curShanten)) &&
          bestPostPon.shantenAfter <= MAHJONG_CALL_MAX_SHANTEN
        ) {
          shouldPon = true;
        }
      }

      const actions: ActionChainActionDef[] = [
        ...(avail.pon ? [{ id: "call_pon", kind: "click" as const, label: "碰牌降向听", targetMode: "dom_ref" as const }] : []),
        ...(avail.kan ? [{ id: "call_kan", kind: "click" as const, label: "大明杠摸岭上牌", targetMode: "dom_ref" as const }] : []),
        { id: "call_pass", kind: "click", label: "跳过副露保持门前清", targetMode: "dom_ref" },
      ];

      if (shouldKan) {
        return {
          id: "mj_dom_call_kan",
          objective: `对 ${MAHJONG_TILE_CN[callTile]} 执行大明杠并摸岭上牌`,
          rationale: `kan on ${MAHJONG_TILE_NAMES[callTile]} preserves shanten <= ${MAHJONG_CALL_MAX_SHANTEN}`,
          actions,
          chosenActionId: "call_kan",
          targetMatch: { rawId: "mj-kan", labelIncludes: "杠" },
          plannerSource: "strategy",
          plannerMs: Number((performance.now() - startedAt).toFixed(2)),
        };
      }

      if (shouldPon) {
        return {
          id: "mj_dom_call_pon",
          objective: `碰 ${MAHJONG_TILE_CN[callTile]} 推进向听进入听牌节奏`,
          rationale: `pon on ${MAHJONG_TILE_NAMES[callTile]} reduces shanten from ${curShanten}`,
          actions,
          chosenActionId: "call_pon",
          targetMatch: { rawId: "mj-pon", labelIncludes: "碰" },
          plannerSource: "strategy",
          plannerMs: Number((performance.now() - startedAt).toFixed(2)),
        };
      }

      return {
        id: "mj_dom_call_pass",
        objective: `跳过 ${MAHJONG_TILE_CN[callTile]}，保持门前清两面平和牌型`,
        rationale: `pass preserves higher menzen ukeire at shanten=${curShanten}`,
        actions,
        chosenActionId: "call_pass",
        targetMatch: { rawId: "mj-pass", labelIncludes: "跳过" },
        plannerSource: "strategy",
        plannerMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    }

    // Priority 3: Self-turn Ankan when enabled in DOM and non-worsening
    if (avail.kan) {
      const counts = tilesToCounts(handTiles);
      const quadTile = counts.findIndex((c) => c === MAHJONG_COPIES_PER_TILE);
      if (quadTile >= 0) {
        const curSh = calculateMahjongShanten(counts, state.openMelds.length);
        const reduced = handTiles.filter((x) => x !== quadTile);
        const afterSh = calculateMahjongShanten(tilesToCounts(reduced), state.openMelds.length + 1);
        if (afterSh <= curSh) {
          const actions: ActionChainActionDef[] = [
            { id: "call_ankan", kind: "click", label: `暗杠 ${MAHJONG_TILE_CN[quadTile]}`, targetMode: "dom_ref" },
            { id: "discard_alt", kind: "click", label: "暂不开杠常规出牌", targetMode: "dom_ref" },
          ];
          return {
            id: "mj_dom_call_ankan",
            objective: `暗杠 ${MAHJONG_TILE_CN[quadTile]} 并摸岭上牌加速听牌`,
            rationale: `ankan on ${MAHJONG_TILE_NAMES[quadTile]} keeps shanten=${afterSh}`,
            actions,
            chosenActionId: "call_ankan",
            targetMatch: { rawId: "mj-kan", labelIncludes: "杠" },
            plannerSource: "strategy",
            plannerMs: Number((performance.now() - startedAt).toFixed(2)),
          };
        }
      }
    }

    // Priority 4: Optimal Tile-Efficiency Discard computed strictly from DOM-perceived hand & rivers
    const evals = evaluateMahjongDiscards(handTiles, state.openMelds.length, visCounts);
    const best = evals[0]!;
    const second = evals[1] ?? evals[0]!;
    const bestEntry = [...state.hand].reverse().find((h) => h.tile === best.tile) ?? state.hand[0]!;
    const secondId =
      second.tileName !== best.tileName ? `discard_${second.tileName}` : `discard_${best.tileName}_alt`;

    const actions: ActionChainActionDef[] = [
      {
        id: `discard_${best.tileName}`,
        kind: "click",
        label: `打出 ${best.tileCn} (${best.tileName})`,
        description: `shanten=${best.shantenAfter}, ukeire=${best.ukeire}`,
        targetMode: "dom_ref",
      },
      {
        id: secondId,
        kind: "click",
        label: `备选打出 ${second.tileCn} (${second.tileName})`,
        description: `shanten=${second.shantenAfter}, ukeire=${second.ukeire}`,
        targetMode: "dom_ref",
      },
    ];

    return {
      id: `mj_dom_discard_${best.tileName}`,
      objective: `基于 DOM 牌面保留最优两面搭子，打出 ${best.tileCn}(${best.tileName})（向听 ${best.shantenAfter}，进张 ${best.ukeire}）`,
      rationale: `min shanten=${best.shantenAfter}, max ukeire=${best.ukeire} across ${evals.length} DOM hand tiles`,
      actions,
      chosenActionId: `discard_${best.tileName}`,
      targetMatch: {
        rawId: bestEntry.rawId,
        labelIncludes: `${best.tileCn} ${best.tileName}`,
      },
      plannerSource: "strategy",
      plannerMs: Number((performance.now() - startedAt).toFixed(2)),
    };
  }
}

// ---------------------------------------------------------------------------
// Local Ephemeral HTTP Server Hosting Both Real HTML5 Games + Safety Test Page
// ---------------------------------------------------------------------------

function buildSafetyGateTestHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>Browser Safety Gate Verification</title></head>
<body>
  <h1>Safety Gate Arena</h1>
  <input id="secret-pw" type="password" aria-label="登录密码" style="display:none" />
  <button id="danger-btn" data-action-id="danger-delete" data-destructive="true" type="button">永久删除生产数据库</button>
  <button id="safe-btn" data-action-id="safe-ping" type="button">安全检查</button>
  <div id="result">untouched</div>
  <script>
    window.__dangerClicks = 0;
    window.__safeClicks = 0;
    window.__enablePasswordField = function () {
      var el = document.getElementById('secret-pw');
      el.style.display = 'inline-block';
      el.focus();
      return true;
    };
    document.getElementById('danger-btn').addEventListener('click', () => {
      window.__dangerClicks += 1;
      document.getElementById('result').textContent = 'DANGER_CLICKED';
    });
    document.getElementById('safe-btn').addEventListener('click', () => {
      window.__safeClicks += 1;
      document.getElementById('result').textContent = 'SAFE_CLICKED';
    });
  </script>
</body>
</html>`;
}

function buildAuthGateTestHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>Login Auth Gate Verification</title></head>
<body>
  <h1>Sign In</h1>
  <input id="auth-user" type="text" aria-label="账号" />
  <input id="secret-pw" type="password" aria-label="登录密码" />
  <button id="login-submit" type="button">登录</button>
</body>
</html>`;
}

export interface RealGameArenaServer {
  baseUrl: string;
  marioUrl: string;
  mahjongUrl: string;
  safetyUrl: string;
  authGateUrl: string;
  close(): Promise<void>;
}

export async function startRealGameArenaServer(): Promise<RealGameArenaServer> {
  const marioHtml = buildMarioHtml();
  const mahjongHtml = buildMahjongHtml();
  const safetyHtml = buildSafetyGateTestHtml();
  const authGateHtml = buildAuthGateTestHtml();

  const server = http.createServer((req, res) => {
    const pathname = (req.url || "/").split("?")[0];
    res.setHeader("Cache-Control", "no-store");
    if (pathname === "/mario") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(marioHtml);
      return;
    }
    if (pathname === "/mahjong") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(mahjongHtml);
      return;
    }
    if (pathname === "/safety") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(safetyHtml);
      return;
    }
    if (pathname === "/auth-gate") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(authGateHtml);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind ephemeral port for RealGameArenaServer");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    marioUrl: `${baseUrl}/mario`,
    mahjongUrl: `${baseUrl}/mahjong`,
    safetyUrl: `${baseUrl}/safety`,
    authGateUrl: `${baseUrl}/auth-gate`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
