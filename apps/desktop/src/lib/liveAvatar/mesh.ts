/**
 * Triangulated 2D grid mesh generator for WebGL2 layer deformation.
 * Pure TypeScript, zero external dependencies.
 */

export const MIN_MESH_GRID_DIVISIONS = 2;
export const MAX_MESH_GRID_DIVISIONS = 24;
export const ALPHA_CULL_THRESHOLD = 4;

export interface LayerMesh {
  /** Base rest vertex positions in normalized canvas space [x0, y0, x1, y1, ...]. */
  basePositions: Float32Array;
  /** Local layer coordinates [u0, v0, u1, v1, ...] in 0..1 (used for both UVs and bend weights). */
  uvs: Float32Array;
  /** Triangle index buffer (every 3 entries form one CCW triangle). */
  indices: Uint16Array;
  /** Wireframe edge index buffer (every 2 entries form one line segment). */
  wireIndices: Uint16Array;
  vertexCount: number;
  triangleCount: number;
  cols: number;
  rows: number;
  rect: [number, number, number, number];
}

function clampGrid(n: number): number {
  if (!Number.isFinite(n)) return MIN_MESH_GRID_DIVISIONS;
  return Math.max(MIN_MESH_GRID_DIVISIONS, Math.min(MAX_MESH_GRID_DIVISIONS, Math.round(n)));
}

/**
 * Builds a triangulated grid mesh covering `rect = [rx, ry, rw, rh]` in 0..1 canvas space.
 * When `alphaMask` (length `maskW * maskH`, 0..255 alpha bytes) is supplied, grid cells
 * whose pixels are entirely transparent are omitted to keep triangle count lean.
 */
export function buildLayerMesh(
  rect: [number, number, number, number],
  gridCols: number,
  gridRows: number,
  alphaMask?: { data: Uint8Array; width: number; height: number } | null,
): LayerMesh {
  const cols = clampGrid(gridCols);
  const rows = clampGrid(gridRows);
  const [rx, ry, rw, rh] = rect;

  const stride = cols + 1;
  const vertexCount = stride * (rows + 1);
  const basePositions = new Float32Array(vertexCount * 2);
  const uvs = new Float32Array(vertexCount * 2);

  for (let r = 0; r <= rows; r += 1) {
    const v = r / rows;
    const py = ry + v * rh;
    for (let c = 0; c <= cols; c += 1) {
      const u = c / cols;
      const px = rx + u * rw;
      const idx = (r * stride + c) * 2;
      basePositions[idx] = px;
      basePositions[idx + 1] = py;
      uvs[idx] = u;
      uvs[idx + 1] = v;
    }
  }

  const triList: number[] = [];
  const wireList: number[] = [];

  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      if (alphaMask && isCellTransparent(alphaMask, c, r, cols, rows)) {
        continue;
      }
      const tl = r * stride + c;
      const tr = tl + 1;
      const bl = (r + 1) * stride + c;
      const br = bl + 1;

      triList.push(tl, bl, tr, tr, bl, br);
      wireList.push(tl, tr, tr, br, br, bl, bl, tl, tr, bl);
    }
  }

  // Fallback: if alpha culling eliminated every cell (e.g. blank placeholder), keep full grid
  if (triList.length === 0) {
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const tl = r * stride + c;
        const tr = tl + 1;
        const bl = (r + 1) * stride + c;
        const br = bl + 1;
        triList.push(tl, bl, tr, tr, bl, br);
        wireList.push(tl, tr, tr, br, br, bl, bl, tl, tr, bl);
      }
    }
  }

  return {
    basePositions,
    uvs,
    indices: new Uint16Array(triList),
    wireIndices: new Uint16Array(wireList),
    vertexCount,
    triangleCount: triList.length / 3,
    cols,
    rows,
    rect: [rx, ry, rw, rh],
  };
}

function isCellTransparent(
  mask: { data: Uint8Array; width: number; height: number },
  col: number,
  row: number,
  cols: number,
  rows: number,
): boolean {
  const { data, width, height } = mask;
  if (width <= 0 || height <= 0 || data.length < width * height) return false;
  const x0 = Math.max(0, Math.floor((col / cols) * width) - 1);
  const x1 = Math.min(width - 1, Math.ceil(((col + 1) / cols) * width));
  const y0 = Math.max(0, Math.floor((row / rows) * height) - 1);
  const y1 = Math.min(height - 1, Math.ceil(((row + 1) / rows) * height));
  for (let y = y0; y <= y1; y += 1) {
    const rowOff = y * width;
    for (let x = x0; x <= x1; x += 1) {
      if ((data[rowOff + x] ?? 0) >= ALPHA_CULL_THRESHOLD) {
        return false;
      }
    }
  }
  return true;
}

/** Extracts an alpha-only byte grid from an HTMLImageElement or canvas for cell culling. */
export function extractAlphaMaskFromSource(
  source: HTMLImageElement | HTMLCanvasElement,
  sampleSize = 64,
): { data: Uint8Array; width: number; height: number } | null {
  if (typeof document === "undefined") return null;
  const w = Math.max(8, Math.min(sampleSize, source instanceof HTMLImageElement ? source.naturalWidth || sampleSize : source.width || sampleSize));
  const h = Math.max(8, Math.min(sampleSize, source instanceof HTMLImageElement ? source.naturalHeight || sampleSize : source.height || sampleSize));
  try {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(source, 0, 0, w, h);
    const rgba = ctx.getImageData(0, 0, w, h).data;
    const alpha = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i += 1) {
      alpha[i] = rgba[i * 4 + 3] ?? 0;
    }
    return { data: alpha, width: w, height: h };
  } catch {
    return null;
  }
}
