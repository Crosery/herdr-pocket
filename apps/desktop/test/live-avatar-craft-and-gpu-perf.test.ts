import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, test } from "node:test";
import {
  createDefaultLiveAvatarRig,
  type LiveAvatarBuiltinPresetId,
  type LiveAvatarExpressionId,
} from "@herdr-pocket/protocol";
import {
  POSE_DIRTY_EPSILON,
  computeLiveAvatarPoseDelta,
  deformLayerMeshVertices,
  evaluateLiveAvatarPose,
  type LiveAvatarEvaluatedPose,
} from "../src/lib/liveAvatar/deform.ts";
import { buildLayerMesh } from "../src/lib/liveAvatar/mesh.ts";
import { createLiveAvatarPhysicsState } from "../src/lib/liveAvatar/physics.ts";
import {
  LIVE_AVATAR_PRESET_LIST,
  resolveLiveAvatarPresetManifest,
} from "../src/lib/liveAvatar/presets.ts";
import {
  SMALL_STATIC_SLOT_MAX_PX,
  SharedLiveAvatarEngine,
  resetSharedLiveAvatarEngineForTests,
} from "../src/lib/liveAvatar/sharedEngine.ts";
import { LiveAvatarWebGLRenderer } from "../src/lib/liveAvatar/webglRenderer.ts";

const DESKTOP_ROOT = resolve(new URL("..", import.meta.url).pathname);
const REPO_ROOT = resolve(DESKTOP_ROOT, "../..");
const PUBLIC_ASSETS = resolve(DESKTOP_ROOT, "public/assets");
const MOBILE_ASSETS = resolve(REPO_ROOT, "apps/mobile/assets");

const IMMUTABLE_SIX_COMPANION_SHA256: Readonly<Record<string, string>> = {
  "companions/color-xiaoyang/default.webp":
    "7c40443b2ca8ea593e7a8125820fbfe51255d3472df586425a8dd569baf2172b",
  "avatars/xiaoyang-night.webp":
    "a6d1d7d7a1694b27ae5fd5d714a66cc654e5488a428354863a2b588d65f1fdb5",
  "avatars/kuro-cat.webp":
    "6e481dc79cfd55c01e09bdee88426f02a4652beaca0b838f13989353dc5b0132",
  "avatars/shiba-dev.webp":
    "7462ed6c85ca7b012c1d93dd946ca23d541f9ec8b8cee423422566e6a4fc58bf",
  "avatars/fox-architect.webp":
    "f328bbb66026d92e8326056e39d1a8120b68873910c41c5b7e2507c26c05fcde",
  "avatars/panda-ops.webp":
    "75a5730615da8de495e13cbe37b1fe2a70d824db112c6df529f191e048896975",
};

const PRESET_IDS: readonly LiveAvatarBuiltinPresetId[] = ["cloud-lamb", "snow-fox", "star-cat"];
const MAX_PRESET_BUNDLE_BYTES = 320 * 1024;
const CANVAS_SPACE_PX = 512;

interface DecodedRgba {
  width: number;
  height: number;
  data: Uint8Array;
}

/** Decodes a WebP image to raw RGBA bytes via `dwebp` PAM output (zero temp files). */
function decodeWebpRgba(filePath: string): DecodedRgba | null {
  try {
    const raw = execFileSync("dwebp", ["-pam", filePath, "-o", "-"], {
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const endHdrMarker = Buffer.from("ENDHDR\n");
    const hdrEnd = raw.indexOf(endHdrMarker);
    if (hdrEnd < 0) return null;
    const header = raw.subarray(0, hdrEnd).toString("ascii");
    const width = Number(header.match(/WIDTH\s+(\d+)/)?.[1] ?? 0);
    const height = Number(header.match(/HEIGHT\s+(\d+)/)?.[1] ?? 0);
    const depth = Number(header.match(/DEPTH\s+(\d+)/)?.[1] ?? 0);
    if (!width || !height || (depth !== 4 && depth !== 3)) return null;
    const payload = raw.subarray(hdrEnd + endHdrMarker.length);
    if (depth === 4) {
      return { width, height, data: new Uint8Array(payload.buffer, payload.byteOffset, width * height * 4) };
    }
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
      rgba[i * 4] = payload[i * 3]!;
      rgba[i * 4 + 1] = payload[i * 3 + 1]!;
      rgba[i * 4 + 2] = payload[i * 3 + 2]!;
      rgba[i * 4 + 3] = 255;
    }
    return { width, height, data: rgba };
  } catch {
    return null;
  }
}

/** Reads width/height directly from a WebP container header (VP8X/VP8L/VP8) in pure JS. */
function readWebpDimensions(filePath: string): { width: number; height: number } {
  const buf = readFileSync(filePath);
  assert.equal(buf.subarray(0, 4).toString("ascii"), "RIFF", `not RIFF: ${filePath}`);
  assert.equal(buf.subarray(8, 12).toString("ascii"), "WEBP", `not WEBP: ${filePath}`);
  const chunk = buf.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X") {
    const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
    const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
    return { width: w, height: h };
  }
  if (chunk === "VP8L") {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  throw new Error(`Unsupported WebP chunk ${chunk} in ${filePath}`);
}

interface MockGlSpy {
  webglContextCount: number;
  webglContextOpts: Record<string, unknown>[];
  bufferDataStaticCount: number;
  bufferDataDynamicCount: number;
  bufferSubDataCount: number;
  drawElementsCount: number;
  clearColorCalls: [number, number, number, number][];
}

function installMockBrowserEnvironment() {
  const spy: MockGlSpy = {
    webglContextCount: 0,
    webglContextOpts: [],
    bufferDataStaticCount: 0,
    bufferDataDynamicCount: 0,
    bufferSubDataCount: 0,
    drawElementsCount: 0,
    clearColorCalls: [],
  };

  let nowMs = 1000;
  let nextRafHandle = 1;
  const rafQueue = new Map<number, (ts: number) => void>();
  const windowListeners = new Map<string, Set<EventListener>>();
  const documentListeners = new Map<string, Set<EventListener>>();
  const intersectionCallbacks: Array<(entries: Array<{ target: unknown; isIntersecting: boolean }>) => void> = [];
  const resizeCallbacks: Array<(entries: Array<{ target: unknown }>) => void> = [];
  let getBoundingClientRectCount = 0;

  const createMockWebGL2Context = () => {
    const STATIC_DRAW = 0x88e4;
    const DYNAMIC_DRAW = 0x88e8;
    return {
      STATIC_DRAW,
      DYNAMIC_DRAW,
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      BLEND: 0x0be2,
      ONE: 1,
      ONE_MINUS_SRC_ALPHA: 0x0303,
      COLOR_BUFFER_BIT: 0x4000,
      STENCIL_BUFFER_BIT: 0x0400,
      STENCIL_TEST: 0x0b90,
      SCISSOR_TEST: 0x0c11,
      ALWAYS: 0x0207,
      EQUAL: 0x0202,
      KEEP: 0x1e00,
      REPLACE: 0x1e01,
      TEXTURE0: 0x84c0,
      TEXTURE_2D: 0x0de1,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      CLAMP_TO_EDGE: 0x812f,
      LINEAR: 0x2601,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      UNSIGNED_SHORT: 0x1403,
      FLOAT: 0x1406,
      ARRAY_BUFFER: 0x8892,
      ELEMENT_ARRAY_BUFFER: 0x8893,
      TRIANGLES: 0x0004,
      LINES: 0x0001,
      UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
      UNPACK_FLIP_Y_WEBGL: 0x9240,
      createShader: () => ({}),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      getShaderInfoLog: () => "",
      deleteShader: () => {},
      createProgram: () => ({}),
      attachShader: () => {},
      linkProgram: () => {},
      getProgramParameter: () => true,
      getProgramInfoLog: () => "",
      deleteProgram: () => {},
      getUniformLocation: (_p: unknown, name: string) => ({ name }),
      getAttribLocation: () => 0,
      createTexture: () => ({}),
      bindTexture: () => {},
      pixelStorei: () => {},
      texParameteri: () => {},
      texImage2D: () => {},
      deleteTexture: () => {},
      createBuffer: () => ({}),
      bindBuffer: () => {},
      bufferData: (_target: number, _data: unknown, usage: number) => {
        if (usage === STATIC_DRAW) spy.bufferDataStaticCount += 1;
        if (usage === DYNAMIC_DRAW) spy.bufferDataDynamicCount += 1;
      },
      bufferSubData: () => {
        spy.bufferSubDataCount += 1;
      },
      deleteBuffer: () => {},
      createVertexArray: () => ({}),
      bindVertexArray: () => {},
      deleteVertexArray: () => {},
      enableVertexAttribArray: () => {},
      vertexAttribPointer: () => {},
      viewport: () => {},
      scissor: () => {},
      enable: () => {},
      disable: () => {},
      blendFunc: () => {},
      clearColor: (r: number, g: number, b: number, a: number) => {
        spy.clearColorCalls.push([r, g, b, a]);
      },
      clearStencil: () => {},
      clear: () => {},
      stencilMask: () => {},
      stencilFunc: () => {},
      stencilOp: () => {},
      useProgram: () => {},
      activeTexture: () => {},
      uniform1i: () => {},
      uniform1f: () => {},
      uniform2f: () => {},
      uniform3f: () => {},
      uniform4f: () => {},
      drawElements: () => {
        spy.drawElementsCount += 1;
      },
    };
  };

  const createMockCanvas = () => {
    const canvas: Record<string, unknown> = {
      width: 256,
      height: 256,
      getBoundingClientRect: () => {
        getBoundingClientRectCount += 1;
        return { left: 100, top: 100, width: 260, height: 260, right: 360, bottom: 360 };
      },
      getContext: (kind: string, opts?: Record<string, unknown>) => {
        if (kind === "webgl2") {
          spy.webglContextCount += 1;
          spy.webglContextOpts.push(opts ?? {});
          return createMockWebGL2Context();
        }
        if (kind === "2d") {
          return {
            fillStyle: "#FFFFFF",
            globalAlpha: 1,
            fillRect: () => {},
            clearRect: () => {},
            drawImage: () => {},
            save: () => {},
            restore: () => {},
            translate: () => {},
            scale: () => {},
            rotate: () => {},
            getImageData: (_x: number, _y: number, w: number, h: number) => ({
              data: new Uint8ClampedArray(w * h * 4).fill(255),
            }),
          };
        }
        return null;
      },
    };
    return canvas as unknown as HTMLCanvasElement;
  };

  class MockImage {
    crossOrigin = "";
    decoding = "";
    naturalWidth = 64;
    naturalHeight = 64;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_v: string) {
      queueMicrotask(() => {
        this.onload?.();
      });
    }
  }

  class MockIntersectionObserver {
    constructor(cb: (entries: Array<{ target: unknown; isIntersecting: boolean }>) => void) {
      intersectionCallbacks.push(cb);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  class MockResizeObserver {
    constructor(cb: (entries: Array<{ target: unknown }>) => void) {
      resizeCallbacks.push(cb);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const prevGlobals = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    Image: (globalThis as Record<string, unknown>).Image,
    HTMLImageElement: (globalThis as Record<string, unknown>).HTMLImageElement,
    IntersectionObserver: (globalThis as Record<string, unknown>).IntersectionObserver,
    ResizeObserver: (globalThis as Record<string, unknown>).ResizeObserver,
    requestAnimationFrame: (globalThis as Record<string, unknown>).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as Record<string, unknown>).cancelAnimationFrame,
    performance: (globalThis as Record<string, unknown>).performance,
  };

  const mockDocument = {
    hidden: false,
    createElement: (tag: string) => {
      if (tag === "canvas") return createMockCanvas();
      return {};
    },
    addEventListener: (type: string, fn: EventListener) => {
      const set = documentListeners.get(type) ?? new Set();
      set.add(fn);
      documentListeners.set(type, set);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      documentListeners.get(type)?.delete(fn);
    },
    dispatch: (type: string, event: Record<string, unknown> = {}) => {
      for (const fn of documentListeners.get(type) ?? []) {
        fn(event as unknown as Event);
      }
    },
  };

  const mockWindow = {
    devicePixelRatio: 2,
    addEventListener: (type: string, fn: EventListener) => {
      const set = windowListeners.get(type) ?? new Set();
      set.add(fn);
      windowListeners.set(type, set);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      windowListeners.get(type)?.delete(fn);
    },
    dispatch: (type: string, event: Record<string, unknown> = {}) => {
      for (const fn of windowListeners.get(type) ?? []) {
        fn(event as unknown as Event);
      }
    },
  };

  Object.assign(globalThis, {
    window: mockWindow,
    document: mockDocument,
    Image: MockImage,
    HTMLImageElement: MockImage,
    IntersectionObserver: MockIntersectionObserver,
    ResizeObserver: MockResizeObserver,
    requestAnimationFrame: (cb: (ts: number) => void) => {
      const h = nextRafHandle++;
      rafQueue.set(h, cb);
      return h;
    },
    cancelAnimationFrame: (h: number) => {
      rafQueue.delete(h);
    },
    performance: { now: () => nowMs },
  });

  const stepFrame = (dtMs: number) => {
    nowMs += dtMs;
    const pending = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of pending) {
      cb(nowMs);
    }
  };

  const emitIntersection = (target: unknown, isIntersecting: boolean) => {
    for (const cb of intersectionCallbacks) {
      cb([{ target, isIntersecting }]);
    }
  };

  const restore = () => {
    resetSharedLiveAvatarEngineForTests();
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete (globalThis as Record<string, unknown>)[k];
      else (globalThis as Record<string, unknown>)[k] = v;
    }
  };

  return {
    spy,
    mockWindow,
    mockDocument,
    createMockCanvas,
    stepFrame,
    emitIntersection,
    getRectReadCount: () => getBoundingClientRectCount,
    resetRectReadCount: () => {
      getBoundingClientRectCount = 0;
    },
    getPendingRafCount: () => rafQueue.size,
    getPointerListenerCount: () => windowListeners.get("pointermove")?.size ?? 0,
    restore,
  };
}

describe("Wave 7 Track 4 — Live2D Craft Integrity & Uncapped GPU-Native Performance Gates", () => {
  afterEach(() => {
    resetSharedLiveAvatarEngineForTests();
  });

  test("existing 6 companion avatars remain 100% SHA-256 immutable & cleaned rig assets sync across desktop + mobile <= 320 KB", () => {
    for (const [rel, expectedHash] of Object.entries(IMMUTABLE_SIX_COMPANION_SHA256)) {
      const full = resolve(PUBLIC_ASSETS, rel);
      assert.equal(existsSync(full), true, `missing existing companion asset: ${rel}`);
      const actual = createHash("sha256").update(readFileSync(full)).digest("hex");
      assert.equal(actual, expectedHash, `existing companion avatar modified: ${rel}`);
    }

    for (const preset of LIVE_AVATAR_PRESET_LIST) {
      const seen = new Set<string>();
      let bytes = 0;
      const preview = resolve(PUBLIC_ASSETS, preset.previewAsset);
      bytes += statSync(preview).size;
      seen.add(preset.previewAsset);

      for (const layer of preset.layers) {
        const dPath = resolve(PUBLIC_ASSETS, layer.asset);
        const mPath = resolve(MOBILE_ASSETS, layer.asset);
        assert.equal(existsSync(dPath), true, `missing desktop asset ${layer.asset}`);
        assert.equal(existsSync(mPath), true, `missing mobile asset ${layer.asset}`);
        if (!seen.has(layer.asset) && layer.asset.startsWith(`live-rigs/${preset.id}/`)) {
          seen.add(layer.asset);
          bytes += statSync(dPath).size;
          assert.equal(
            createHash("sha256").update(readFileSync(dPath)).digest("hex"),
            createHash("sha256").update(readFileSync(mPath)).digest("hex"),
            `desktop/mobile live-rig asset mismatch: ${layer.asset}`,
          );
        }
      }
      assert.ok(bytes <= MAX_PRESET_BUNDLE_BYTES, `${preset.id} exceeds 320 KB budget (${bytes} B)`);
    }
  });

  test("zero chin/neck seam pixel integrity across ALL 3 presets (body_collar, face_base, back_hair)", () => {
    for (const presetId of PRESET_IDS) {
      const manifest = resolveLiveAvatarPresetManifest(presetId);
      const bodyLayer = manifest.layers.find((l) => l.role === "body_collar")!;
      const faceLayer = manifest.layers.find((l) => l.role === "face_base")!;
      const backHairLayer = manifest.layers.find((l) => l.role === "back_hair")!;

      const bodyPath = resolve(PUBLIC_ASSETS, bodyLayer.asset);
      const facePath = resolve(PUBLIC_ASSETS, faceLayer.asset);
      const hairPath = resolve(PUBLIC_ASSETS, backHairLayer.asset);

      // 1. Measured manifest rects match actual WebP dimensions cleanly
      const bodyDim = readWebpDimensions(bodyPath);
      const faceDim = readWebpDimensions(facePath);
      assert.ok(
        Math.abs(bodyLayer.rect[2] * CANVAS_SPACE_PX - bodyDim.width) <= 2 &&
          Math.abs(bodyLayer.rect[3] * CANVAS_SPACE_PX - bodyDim.height) <= 2,
        `${presetId} body_collar rect does not match WebP dimensions`,
      );
      assert.ok(
        Math.abs(faceLayer.rect[2] * CANVAS_SPACE_PX - faceDim.width) <= 2 &&
          Math.abs(faceLayer.rect[3] * CANVAS_SPACE_PX - faceDim.height) <= 2,
        `${presetId} face_base rect does not match WebP dimensions`,
      );

      // 2. Continuous neck extends >= 20px UP behind face_base jawline (prevents floating gap at max head tilt)
      const faceBottomY = faceLayer.rect[1] + faceLayer.rect[3];
      const neckOverlapPx = (faceBottomY - bodyLayer.rect[1]) * CANVAS_SPACE_PX;
      assert.ok(
        neckOverlapPx >= 20,
        `${presetId} neck overlap (${neckOverlapPx.toFixed(1)}px) too shallow; must extend >= 20px behind face_base`,
      );

      // 3. Anatomical headPivot lies right inside the neck joint (near/just below chin tip)
      assert.ok(
        manifest.headPivot[1] >= faceBottomY - 0.02 && manifest.headPivot[1] <= faceBottomY + 0.04,
        `${presetId} headPivot Y (${manifest.headPivot[1]}) not anchored at anatomical neck joint near chin (${faceBottomY.toFixed(4)})`,
      );

      // 4. Direct decoded RGBA pixel inspection (runs wherever dwebp is available)
      const bodyRgba = decodeWebpRgba(bodyPath);
      const faceRgba = decodeWebpRgba(facePath);
      const hairRgba = decodeWebpRgba(hairPath);
      if (bodyRgba && faceRgba && hairRgba) {
        // (a) body_collar top-center neck column must be continuous neck skin with ZERO dark duplicate chin V-line
        const bcx = Math.floor(bodyRgba.width / 2);
        const centerLums: number[] = [];
        for (let y = 5; y < Math.min(24, bodyRgba.height); y += 1) {
          const o = (y * bodyRgba.width + bcx) * 4;
          const a = bodyRgba.data[o + 3]!;
          assert.ok(a >= 240, `${presetId} body_collar neck gap at center row ${y} (alpha=${a})`);
          const lum =
            bodyRgba.data[o]! * 0.299 +
            bodyRgba.data[o + 1]! * 0.587 +
            bodyRgba.data[o + 2]! * 0.114;
          centerLums.push(lum);
        }
        const minNeckLum = Math.min(...centerLums);
        const maxNeckLum = Math.max(...centerLums);
        assert.ok(
          minNeckLum > 155 && maxNeckLum - minNeckLum < 38,
          `${presetId} body_collar top neck contains duplicate chin line/seam (lum range ${minNeckLum.toFixed(0)}..${maxNeckLum.toFixed(0)})`,
        );

        // (b) body_collar top band outside the neck cylinder (left/right cheek wings) must be transparent (old chin wedge erased!)
        const leftWingOffset = (8 * bodyRgba.width + (bcx - 52)) * 4;
        const rightWingOffset = (8 * bodyRgba.width + (bcx + 52)) * 4;
        assert.equal(bodyRgba.data[leftWingOffset + 3], 0, `${presetId} body_collar left chin wing not erased`);
        assert.equal(bodyRgba.data[rightWingOffset + 3], 0, `${presetId} body_collar right chin wing not erased`);

        // (c) face_base must have ZERO hanging neck stub below its jawline contour
        const fcx = Math.floor(faceRgba.width / 2);
        const midLum =
          faceRgba.data[(Math.floor(faceRgba.height * 0.5) * faceRgba.width + fcx) * 4]! * 0.299 +
          faceRgba.data[(Math.floor(faceRgba.height * 0.5) * faceRgba.width + fcx) * 4 + 1]! * 0.587 +
          faceRgba.data[(Math.floor(faceRgba.height * 0.5) * faceRgba.width + fcx) * 4 + 2]! * 0.114;
        let jawRow = -1;
        for (let y = Math.floor(faceRgba.height * 0.82); y < faceRgba.height; y += 1) {
          const o = (y * faceRgba.width + fcx) * 4;
          const a = faceRgba.data[o + 3]!;
          const lum =
            faceRgba.data[o]! * 0.299 +
            faceRgba.data[o + 1]! * 0.587 +
            faceRgba.data[o + 2]! * 0.114;
          if (a > 120 && lum < midLum - 32) {
            jawRow = y;
            break;
          }
        }
        assert.ok(jawRow > 0, `${presetId} face_base missing crisp jawline contour`);
        // Below jawRow + 2, ZERO opaque neck pixels may hang below the chin!
        let hangingOpaque = 0;
        for (let y = jawRow + 3; y < faceRgba.height; y += 1) {
          for (let x = fcx - 24; x <= fcx + 24; x += 1) {
            if (faceRgba.data[(y * faceRgba.width + x) * 4 + 3]! > 32) {
              hangingOpaque += 1;
            }
          }
        }
        assert.equal(
          hangingOpaque,
          0,
          `${presetId} face_base still has ${hangingOpaque} hanging neck-stub pixels below chin contour`,
        );

        // (d) back_hair must have minimal semi-transparent erasure halo (< 4% of opaque area)
        let opaqueCount = 0;
        let midHaloCount = 0;
        for (let i = 3; i < hairRgba.data.length; i += 4) {
          const a = hairRgba.data[i]!;
          if (a >= 220) opaqueCount += 1;
          else if (a >= 15 && a <= 165) midHaloCount += 1;
        }
        const haloRatio = midHaloCount / Math.max(1, opaqueCount);
        assert.ok(
          haloRatio < 0.045,
          `${presetId} back_hair still carries semi-transparent halo smears (ratio=${(haloRatio * 100).toFixed(2)}%)`,
        );
      }
    }
  });

  test("GPU-native vertex shader executes ZERO per-frame bufferSubData uploads after STATIC_DRAW initialization", async () => {
    const env = installMockBrowserEnvironment();
    try {
      const canvas = env.createMockCanvas();
      const renderer = new LiveAvatarWebGLRenderer(canvas);
      assert.equal(renderer.backend, "webgl2");
      assert.equal(env.spy.webglContextCount, 1);
      assert.equal(
        env.spy.webglContextOpts[0]?.preserveDrawingBuffer,
        false,
        "WebGL2 context must set preserveDrawingBuffer: false to prevent macOS WebKit framebuffer bloat",
      );

      const rig = createDefaultLiveAvatarRig("cloud-lamb");
      const manifest = resolveLiveAvatarPresetManifest("cloud-lamb");
      await renderer.ensureLayerSet("preset:cloud-lamb", manifest.layers, (a) => `/assets/${a}`);

      assert.ok(env.spy.bufferDataStaticCount > 0, "expected STATIC_DRAW uploads during layer init");
      assert.equal(env.spy.bufferDataDynamicCount, 0, "must NEVER allocate DYNAMIC_DRAW mesh buffers");
      assert.equal(env.spy.bufferSubDataCount, 0, "must NEVER call bufferSubData during init");

      // Render 120 consecutive animated frames at 120Hz (dt = 8.33ms)
      const physics = createLiveAvatarPhysicsState();
      for (let f = 0; f < 120; f += 1) {
        const pose = evaluateLiveAvatarPose({
          rig,
          physics,
          mood: "idle",
          elapsedSec: f / 120,
          dtSec: 1 / 120,
          pointerX: Math.sin(f * 0.1),
          pointerY: Math.cos(f * 0.08),
          pointerActive: true,
        });
        renderer.render({
          rig,
          pose,
          headPivot: manifest.headPivot,
          layerSetKey: "preset:cloud-lamb",
          showWireframe: f % 30 === 0,
        });
      }

      assert.equal(
        env.spy.bufferSubDataCount,
        0,
        "GPU vertex shader pipeline MUST perform 0 bufferSubData calls across 120 animated frames",
      );
      assert.ok(env.spy.drawElementsCount > 120, "expected GPU drawElements calls across 120 frames");
      // Verify every clearColor enforces strict #FFFFFF white background
      for (const rgba of env.spy.clearColorCalls) {
        assert.deepEqual(rgba, [1, 1, 1, 1]);
      }
      renderer.dispose();
    } finally {
      env.restore();
    }
  });

  test("SharedLiveAvatarEngine performance gates: <=1 WebGL2 ctx for 5 slots, 0 reflows on 500 pointermoves, 0 draws when off-screen/hidden/clean, uncapped 120Hz+ rAF", async () => {
    const env = installMockBrowserEnvironment();
    try {
      const engine = new SharedLiveAvatarEngine();
      const rig = createDefaultLiveAvatarRig("cloud-lamb");
      const manifest = resolveLiveAvatarPresetManifest("cloud-lamb");

      const makeSlot = (displaySize: number, interactive: boolean) => {
        const canvas = env.createMockCanvas();
        const id = engine.register(canvas, {
          rig,
          layerSetKey: "preset:cloud-lamb",
          layers: manifest.layers,
          resolveSrc: (a) => `/assets/${a}`,
          headPivot: manifest.headPivot,
          displaySize,
          backingSize: displaySize * 2,
          mood: "idle",
          speaking: false,
          interactive,
          motionPaused: false,
          reducedMotion: false,
        });
        return { id, canvas };
      };

      // Mount 5 surfaces simultaneously: sidebar 22px, profile 40px, 2x thumbs 44px, main stage 58px, studio 260px
      const sidebar = makeSlot(22, false);
      const profile = makeSlot(40, false);
      const thumbA = makeSlot(SMALL_STATIC_SLOT_MAX_PX, false);
      const stage = makeSlot(58, true);
      const studio = makeSlot(260, true);

      // Flush microtask image loads
      await new Promise((r) => setTimeout(r, 0));

      // Gate A: <= 1 WebGL2 context across all 5 surfaces + only 2 animating surfaces (small <=48px are static!)
      assert.equal(env.spy.webglContextCount, 1, "must create AT MOST ONE WebGL2 context across all mounted slots");
      assert.equal(engine.getDiagnostics().slotCount, 5);
      assert.equal(engine.getDiagnostics().animatingSlotCount, 2, "small non-interactive slots must not run continuous rAF");
      assert.equal(env.getPointerListenerCount(), 1, "must attach at most ONE shared window.pointermove listener");

      // Gate B: 500 rapid pointermove events trigger ZERO getBoundingClientRect() calls (no forced layout reflow!)
      env.resetRectReadCount();
      for (let i = 0; i < 500; i += 1) {
        env.mockWindow.dispatch("pointermove", { clientX: 100 + i * 0.5, clientY: 180 + (i % 40) });
      }
      assert.equal(
        env.getRectReadCount(),
        0,
        "500 pointermove events must trigger 0 getBoundingClientRect() calls",
      );

      // Gate E: Uncapped 120Hz (8.33ms per frame) rAF runs cleanly on EVERY frame with NO 30fps clamp!
      const drawsBefore120Hz = engine.getDiagnostics().totalCompositorDraws;
      for (let i = 0; i < 12; i += 1) {
        env.stepFrame(1000 / 120);
      }
      const drawsDuring120Hz = engine.getDiagnostics().totalCompositorDraws - drawsBefore120Hz;
      assert.ok(
        drawsDuring120Hz >= 20,
        `expected uncapped 120Hz rendering for 2 active slots (>=20 draws in 12 frames), got ${drawsDuring120Hz}`,
      );
      // Rect cache was read only once per active interactive canvas on first rAF, NOT on every frame
      assert.ok(env.getRectReadCount() <= 2, `expected cached rects (<=2 reads), got ${env.getRectReadCount()}`);

      // Gate D1: Off-screen canvases via IntersectionObserver skip 100% of renders & stop rAF
      env.emitIntersection(stage.canvas, false);
      env.emitIntersection(studio.canvas, false);
      const drawsWhenOffscreenStart = engine.getDiagnostics().totalCompositorDraws;
      env.stepFrame(16);
      env.stepFrame(16);
      assert.equal(
        engine.getDiagnostics().totalCompositorDraws,
        drawsWhenOffscreenStart,
        "off-screen canvases must perform 0 draws",
      );
      assert.equal(engine.getDiagnostics().rafActive, false, "rAF must stop completely when all animating canvases are off-screen");

      // Bring studio back on-screen, then hide tab (`document.hidden = true`) -> 0 draws & rAF stopped
      env.emitIntersection(studio.canvas, true);
      env.stepFrame(16);
      env.mockDocument.hidden = true;
      env.mockDocument.dispatch("visibilitychange");
      const drawsWhenHiddenStart = engine.getDiagnostics().totalCompositorDraws;
      env.stepFrame(16);
      env.stepFrame(16);
      assert.equal(engine.getDiagnostics().totalCompositorDraws, drawsWhenHiddenStart, "hidden document must perform 0 draws");
      assert.equal(engine.getDiagnostics().rafActive, false, "rAF must cancel immediately when document.hidden is true");

      // Restore visibility & verify dirty-frame skip (< 1e-4 pose delta) skips redundant GPU draws
      env.mockDocument.hidden = false;
      env.mockDocument.dispatch("visibilitychange");
      const calmRig = createDefaultLiveAvatarRig("cloud-lamb");
      calmRig.motion.autoBreath = false;
      calmRig.motion.autoBlink = false;
      calmRig.motion.pointerFollow = false;
      calmRig.motion.physicsStrength = 0;
      engine.update(studio.id, {
        rig: calmRig,
        layerSetKey: "preset:cloud-lamb",
        layers: manifest.layers,
        resolveSrc: (a) => `/assets/${a}`,
        headPivot: manifest.headPivot,
        displaySize: 260,
        backingSize: 520,
        mood: "idle",
        speaking: false,
        interactive: true,
        motionPaused: false,
        reducedMotion: false,
        overrides: { angleX: 0, angleY: 0, angleZ: 0, gazeX: 0, gazeY: 0, mouthOpen: 0 },
      });
      // Settle springs cleanly, then confirm steady frames emit 0 GPU draws
      for (let i = 0; i < 60; i += 1) env.stepFrame(16);
      const steadyStart = engine.getDiagnostics().totalCompositorDraws;
      for (let i = 0; i < 15; i += 1) env.stepFrame(16);
      assert.equal(
        engine.getDiagnostics().totalCompositorDraws,
        steadyStart,
        "dirty-frame skip must skip 100% of GPU draws once pose delta < 1e-4",
      );

      for (const s of [sidebar, profile, thumbA, stage, studio]) {
        engine.unregister(s.id);
      }
      engine.dispose();
    } finally {
      env.restore();
    }
  });

  test("all 5 expressions and all 6 states produce unmistakable distinct pose outputs & 2.5D spherical perspective", () => {
    const expressions: readonly LiveAvatarExpressionId[] = ["idle", "happy", "wink", "starry", "focused"];
    const poses = new Map<LiveAvatarExpressionId, LiveAvatarEvaluatedPose>();

    for (const expr of expressions) {
      const rig = createDefaultLiveAvatarRig("cloud-lamb");
      rig.appearance.defaultExpression = expr;
      const physics = createLiveAvatarPhysicsState();
      // Step 40 frames so springs settle onto the expression's target posture
      let pose!: LiveAvatarEvaluatedPose;
      for (let i = 0; i < 40; i += 1) {
        pose = evaluateLiveAvatarPose({
          rig,
          physics,
          mood: "idle",
          elapsedSec: 0.35 + i * 0.016,
          dtSec: 0.016,
          pointerX: 0,
          pointerY: 0,
          pointerActive: false,
        });
      }
      poses.set(expr, pose);
    }

    // Specific craft signatures
    const natural = poses.get("idle")!;
    const happy = poses.get("happy")!;
    const wink = poses.get("wink")!;
    const starry = poses.get("starry")!;
    const focused = poses.get("focused")!;

    assert.ok(happy.eyeSmileL >= 0.95 && happy.eyeSmileR >= 0.95 && happy.mouthKind === "open");
    assert.ok(wink.eyeSmileL >= 0.95 && wink.eyeSmileR <= 0.05 && wink.eyeOpenR >= 0.8, "wink must be one-eye smile + one-eye open");
    assert.ok(starry.eyeStarryWeight >= 0.95 && starry.eyeSmileWeight <= 0.05);
    assert.ok(
      focused.eyeFocus >= 0.95 && focused.mouthScaleX < 0.72 && focused.mouthScaleY < 0.45 && focused.angleY > natural.angleY + 0.1,
      "focused expression must distinctly narrow eyes, compact mouth, and lean attentively vs natural smile",
    );

    // Every pair of expressions must be unmistakably separated
    for (let i = 0; i < expressions.length; i += 1) {
      for (let j = i + 1; j < expressions.length; j += 1) {
        const a = poses.get(expressions[i]!)!;
        const b = poses.get(expressions[j]!)!;
        const delta = computeLiveAvatarPoseDelta(a, b);
        assert.ok(
          delta > 0.25,
          `expressions ${expressions[i]} and ${expressions[j]} are too similar (delta=${delta.toFixed(3)})`,
        );
      }
    }

    // All 6 stage states (idle, listening, thinking, happy, alert, speaking) distinct
    const rig = createDefaultLiveAvatarRig("snow-fox");
    const evalState = (mood: "idle" | "listening" | "thinking" | "happy" | "alert", speaking: boolean, t = 0.22) => {
      const ph = createLiveAvatarPhysicsState();
      let p!: LiveAvatarEvaluatedPose;
      for (let i = 0; i < 40; i += 1) {
        p = evaluateLiveAvatarPose({
          rig,
          physics: ph,
          mood,
          speaking,
          elapsedSec: t + i * 0.016,
          dtSec: 0.016,
          pointerX: 0,
          pointerY: 0,
          pointerActive: false,
        });
      }
      return p;
    };
    const statePoses = [
      ["idle", evalState("idle", false)],
      ["listening", evalState("listening", false)],
      ["thinking", evalState("thinking", false)],
      ["happy", evalState("happy", false)],
      ["alert", evalState("alert", false)],
      ["speaking", evalState("idle", true, 0.04)],
    ] as const;

    for (let i = 0; i < statePoses.length; i += 1) {
      for (let j = i + 1; j < statePoses.length; j += 1) {
        const d = computeLiveAvatarPoseDelta(statePoses[i]![1], statePoses[j]![1]);
        assert.ok(d > 0.15, `states ${statePoses[i]![0]} and ${statePoses[j]![0]} too similar (delta=${d.toFixed(3)})`);
      }
    }

    // True 2.5D spherical perspective check: turning right (+0.85) compresses far right cheek more than near left cheek
    const manifest = resolveLiveAvatarPresetManifest("cloud-lamb");
    const faceLayer = manifest.layers.find((l) => l.role === "face_base")!;
    const backHairLayer = manifest.layers.find((l) => l.role === "back_hair")!;
    const faceMesh = buildLayerMesh(faceLayer.rect, faceLayer.grid[0], faceLayer.grid[1], null);
    const backMesh = buildLayerMesh(backHairLayer.rect, backHairLayer.grid[0], backHairLayer.grid[1], null);

    const turnRightPose = evaluateLiveAvatarPose({
      rig,
      physics: createLiveAvatarPhysicsState(),
      mood: "idle",
      elapsedSec: 0,
      dtSec: 0,
      pointerX: 0,
      pointerY: 0,
      pointerActive: false,
      reducedMotion: true,
      overrides: { angleX: 0.85, angleY: -0.6, angleZ: 0 },
    });
    const neutralPose = evaluateLiveAvatarPose({
      rig,
      physics: createLiveAvatarPhysicsState(),
      mood: "idle",
      elapsedSec: 0,
      dtSec: 0,
      pointerX: 0,
      pointerY: 0,
      pointerActive: false,
      reducedMotion: true,
      overrides: { angleX: 0, angleY: 0, angleZ: 0 },
    });

    const faceNeutral = deformLayerMeshVertices(faceMesh, faceLayer, neutralPose, manifest.headPivot, new Float32Array(faceMesh.basePositions.length));
    const faceRight = deformLayerMeshVertices(faceMesh, faceLayer, turnRightPose, manifest.headPivot, new Float32Array(faceMesh.basePositions.length));
    const backNeutral = deformLayerMeshVertices(backMesh, backHairLayer, neutralPose, manifest.headPivot, new Float32Array(backMesh.basePositions.length));
    const backRight = deformLayerMeshVertices(backMesh, backHairLayer, turnRightPose, manifest.headPivot, new Float32Array(backMesh.basePositions.length));

    const stride = faceMesh.cols + 1;
    const midRow = Math.floor(faceMesh.rows / 2);
    const leftIdx = (midRow * stride + 0) * 2;
    const centerIdx = (midRow * stride + Math.floor(faceMesh.cols / 2)) * 2;
    const rightIdx = (midRow * stride + faceMesh.cols) * 2;

    const nearSpanBefore = faceNeutral[centerIdx]! - faceNeutral[leftIdx]!;
    const farSpanBefore = faceNeutral[rightIdx]! - faceNeutral[centerIdx]!;
    const nearSpanAfter = faceRight[centerIdx]! - faceRight[leftIdx]!;
    const farSpanAfter = faceRight[rightIdx]! - faceRight[centerIdx]!;

    assert.ok(
      farSpanAfter / farSpanBefore < nearSpanAfter / nearSpanBefore - 0.03,
      "2.5D perspective must foreshorten far cheek more strongly than near cheek on yaw",
    );

    // Back hair (depth < 0) shifts less than / counter to front face so head shows true 2.5D volume
    const faceCenterShiftX = faceRight[centerIdx]! - faceNeutral[centerIdx]!;
    const backCenterShiftX = backRight[centerIdx]! - backNeutral[centerIdx]!;
    assert.ok(
      faceCenterShiftX > backCenterShiftX + 0.015,
      `expected 2.5D parallax separation between face (${faceCenterShiftX.toFixed(4)}) and back_hair (${backCenterShiftX.toFixed(4)})`,
    );

    // Dirty epsilon sanity
    assert.equal(computeLiveAvatarPoseDelta(neutralPose, neutralPose) < POSE_DIRTY_EPSILON, true);
  });

  test("studio 3x2 symmetric mood grid & mobile static small-slot perf guardrails", () => {
    const css = readFileSync(resolve(DESKTOP_ROOT, "src/styles/live-avatar.css"), "utf8");
    assert.match(
      css,
      /\.la-mood-strip\s*\{[^}]*display\s*:\s*grid[^}]*grid-template-columns\s*:\s*repeat\(3,/s,
      "la-mood-strip must use a clean symmetric 3x2 CSS grid (no orphan 6th button)",
    );
    assert.doesNotMatch(css, /:has\(/, "CSS must never use :has()");

    const mobileSrc = readFileSync(
      resolve(REPO_ROOT, "apps/mobile/src/components/LiveDynamicAvatar.tsx"),
      "utf8",
    );
    assert.match(mobileSrc, /MOBILE_STATIC_AVATAR_MAX_PX\s*=\s*44/);
    assert.match(mobileSrc, /staticOnly\s*\|\|\s*size\s*<=\s*MOBILE_STATIC_AVATAR_MAX_PX/);
    assert.match(mobileSrc, /mobile-live-dynamic-avatar-static/);
  });
});
