/**
 * Pure TypeScript interactive local-demo Portal renderer & state machine for Mobile demo mode.
 *
 * - Zero external dependencies, zero network access, zero DOM/Canvas dependency (works identically
 *   in React Native Hermes on Android/iOS, Node.js tests, and Web).
 * - Encodes real 480x300 8-bit indexed-palette PNG frames (`IHDR`/`PLTE`/`IDAT`/`IEND` + RFC 1950
 *   stored zlib blocks) so RPC (`portal.frame`) and stream (`portal_frame`) emit byte-identical,
 *   truthful-dimension interactive frames from a single state source of truth.
 * - Clearly marks every frame as a local interactive simulation (never fakes OAuth or Relay RTT).
 */
import type { PortalFramePayload, PortalInputAction, PortalItem } from "@herdr-pocket/protocol";
import { DemoPixelCanvas, demoBytesToBase64, encodeIndexedPng } from "./mockDemoPngEncoder.ts";

export { encodeIndexedPng };

export const DEMO_PORTAL_WIDTH = 480;
export const DEMO_PORTAL_HEIGHT = 300;
export const DEMO_PORTAL_DEFAULT_ID = "ptl-m-demo";
export const DEMO_PORTAL_DEFAULT_URL = "demo://interactive-sandbox/overview";
export const DEMO_PORTAL_DEFAULT_TITLE = "本地演示示例页 · 非真实远程流";
export const DEMO_PORTAL_HONEST_LABEL = "本地演示模拟（非真实远程流）";
export const DEMO_PORTAL_MAX_SCROLL = 11;

export function isDemoPortalServer(server: string | null | undefined): boolean {
  return Boolean(server && server.startsWith("mock://"));
}
const DEMO_TOTAL_ROWS = 16;
const DEMO_VISIBLE_ROWS = 5;

export type DemoPortalTab = "overview" | "board" | "desktop";

export interface DemoHitBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** Pixel-exact hit boxes inside the 480x300 canvas (shared by hit-testing and rendering). */
export const DEMO_PORTAL_BOXES = {
  tabOverview: { x: 18, y: 44, w: 112, h: 28 },
  tabBoard: { x: 138, y: 44, w: 112, h: 28 },
  tabDesktop: { x: 258, y: 44, w: 112, h: 28 },
  btnReset: { x: 382, y: 44, w: 80, h: 28 },
  btnIncrement: { x: 32, y: 146, w: 200, h: 36 },
  btnToggle: { x: 32, y: 192, w: 200, h: 34 },
  sliderTrack: { x: 32, y: 258, w: 200, h: 24 },
  listArea: { x: 260, y: 84, w: 202, h: 202 },
  btnScrollUp: { x: 434, y: 92, w: 22, h: 24 },
  btnScrollDown: { x: 434, y: 254, w: 22, h: 24 },
} as const satisfies Record<string, DemoHitBox>;

function boxCenter(box: DemoHitBox): { nx: number; ny: number } {
  return {
    nx: (box.x + box.w / 2) / DEMO_PORTAL_WIDTH,
    ny: (box.y + box.h / 2) / DEMO_PORTAL_HEIGHT,
  };
}

/** Exported normalized hit centers `[0..1]` for deterministic interaction and tests. */
export const DEMO_PORTAL_TARGETS = {
  tabOverview: boxCenter(DEMO_PORTAL_BOXES.tabOverview),
  tabBoard: boxCenter(DEMO_PORTAL_BOXES.tabBoard),
  tabDesktop: boxCenter(DEMO_PORTAL_BOXES.tabDesktop),
  btnReset: boxCenter(DEMO_PORTAL_BOXES.btnReset),
  btnIncrement: boxCenter(DEMO_PORTAL_BOXES.btnIncrement),
  btnToggle: boxCenter(DEMO_PORTAL_BOXES.btnToggle),
  sliderTrackLeft: { nx: (DEMO_PORTAL_BOXES.sliderTrack.x + 16) / DEMO_PORTAL_WIDTH, ny: boxCenter(DEMO_PORTAL_BOXES.sliderTrack).ny },
  sliderTrackRight: { nx: (DEMO_PORTAL_BOXES.sliderTrack.x + DEMO_PORTAL_BOXES.sliderTrack.w - 16) / DEMO_PORTAL_WIDTH, ny: boxCenter(DEMO_PORTAL_BOXES.sliderTrack).ny },
  listCenter: boxCenter(DEMO_PORTAL_BOXES.listArea),
  btnScrollUp: boxCenter(DEMO_PORTAL_BOXES.btnScrollUp),
  btnScrollDown: boxCenter(DEMO_PORTAL_BOXES.btnScrollDown),
} as const;

export interface DemoPortalState {
  tab: DemoPortalTab;
  counter: number;
  taps: number;
  darkSurface: boolean;
  sliderPct: number;
  scrollOffset: number;
  selectedRow: number;
  typedText: string;
  lastAction: string;
  cursorX: number;
  cursorY: number;
  showCursor: boolean;
  lastTapX: number | null;
  lastTapY: number | null;
  pointerDown: boolean;
  dragKind: "none" | "slider" | "list";
  dragStartY: number;
  dragStartScroll: number;
  history: string[];
  historyIdx: number;
}

const TAB_URLS: Record<DemoPortalTab, string> = {
  overview: "demo://interactive-sandbox/overview",
  board: "demo://interactive-sandbox/board",
  desktop: "demo://interactive-sandbox/desktop",
};

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0.5;
  return Math.max(0, Math.min(1, v));
}

function hitTest(px: number, py: number, box: DemoHitBox): boolean {
  return px >= box.x && px <= box.x + box.w && py >= box.y && py <= box.y + box.h;
}

function sliderPctFromPx(px: number): number {
  const b = DEMO_PORTAL_BOXES.sliderTrack;
  return Math.round(clamp01((px - b.x) / b.w) * 100);
}

function createInitialState(item: PortalItem): DemoPortalState {
  const tab: DemoPortalTab = item.kind === "window" ? "desktop" : "overview";
  const initialUrl = item.url || TAB_URLS[tab];
  return {
    tab,
    counter: 0,
    taps: 0,
    darkSurface: false,
    sliderPct: 40,
    scrollOffset: 0,
    selectedRow: 0,
    typedText: "",
    lastAction: "READY",
    cursorX: 0.48,
    cursorY: 0.52,
    showCursor: true,
    lastTapX: null,
    lastTapY: null,
    pointerDown: false,
    dragKind: "none",
    dragStartY: 0,
    dragStartScroll: 0,
    history: [initialUrl],
    historyIdx: 0,
  };
}

function renderDemoPixels(state: DemoPortalState, item: PortalItem): Uint8Array {
  const bg = state.darkSurface ? 3 : 0;
  const card = state.darkSurface ? 10 : 1;
  const border = state.darkSurface ? 11 : 2;
  const ink = state.darkSurface ? 1 : 3;
  const muted = state.darkSurface ? 2 : 4;
  const canvas = new DemoPixelCanvas(DEMO_PORTAL_WIDTH, DEMO_PORTAL_HEIGHT, bg);

  // 1. Top honest simulation banner (explicitly NOT a real remote stream or OAuth page)
  canvas.fillRect(0, 0, DEMO_PORTAL_WIDTH, 36, state.tab === "desktop" ? 10 : 7);
  canvas.fillRect(16, 12, 10, 10, 8);
  canvas.drawText("LOCAL DEMO - SIMULATED SCREEN", 34, 14, 1, 1);
  const modeTag = state.tab === "desktop" ? "DESKTOP" : state.tab === "board" ? "BOARD" : "PAGE 1";
  canvas.fillRect(392, 8, 72, 20, state.tab === "desktop" ? 12 : 5);
  canvas.drawText(modeTag, 404, 15, 1, 1);

  // 2. Interactive Tab Strip + Reset button
  const tabs: Array<{ key: DemoPortalTab; label: string; box: DemoHitBox }> = [
    { key: "overview", label: "OVERVIEW", box: DEMO_PORTAL_BOXES.tabOverview },
    { key: "board", label: "BOARD", box: DEMO_PORTAL_BOXES.tabBoard },
    { key: "desktop", label: "DESKTOP", box: DEMO_PORTAL_BOXES.tabDesktop },
  ];
  for (const t of tabs) {
    const active = state.tab === t.key;
    canvas.fillRect(t.box.x, t.box.y, t.box.w, t.box.h, active ? 6 : card);
    canvas.strokeRect(t.box.x, t.box.y, t.box.w, t.box.h, active ? 5 : border, active ? 2 : 1);
    canvas.drawText(t.label, t.box.x + 16, t.box.y + 10, active ? 7 : ink, 1);
  }
  const rst = DEMO_PORTAL_BOXES.btnReset;
  canvas.fillRect(rst.x, rst.y, rst.w, rst.h, state.darkSurface ? 11 : 13);
  canvas.strokeRect(rst.x, rst.y, rst.w, rst.h, 12, 1);
  canvas.drawText("RESET", rst.x + 22, rst.y + 10, state.darkSurface ? 1 : 3, 1);

  // 3. Left Interactive Control Card
  canvas.fillRect(18, 84, 228, 202, card);
  canvas.strokeRect(18, 84, 228, 202, border, 1);
  const cardHeading = item.kind === "window" || state.tab === "desktop" ? "DEMO DESKTOP" : state.tab === "board" ? "TASK SANDBOX" : "TAP + DRAG DEMO";
  canvas.drawText(cardHeading, 32, 96, ink, 1);
  canvas.fillRect(180, 92, 54, 16, state.counter > 0 ? 9 : 6);
  canvas.drawText(`#${state.counter}`, 194, 97, state.counter > 0 ? 3 : 7, 1);

  canvas.drawText(`COUNT: ${state.counter}  TAPS: ${state.taps}`, 32, 114, ink, 1);
  canvas.drawText(`ACT: ${state.lastAction.slice(0, 24)}`, 32, 128, muted, 1);

  // Primary "+1 TAP" button
  const inc = DEMO_PORTAL_BOXES.btnIncrement;
  canvas.fillRect(inc.x, inc.y, inc.w, inc.h, 5);
  canvas.strokeRect(inc.x, inc.y, inc.w, inc.h, 7, 1);
  canvas.drawText(`+1 COUNT (${state.counter})`, inc.x + 36, inc.y + 14, 1, 1);

  // Secondary surface toggle button
  const tog = DEMO_PORTAL_BOXES.btnToggle;
  canvas.fillRect(tog.x, tog.y, tog.w, tog.h, state.darkSurface ? 12 : 6);
  canvas.strokeRect(tog.x, tog.y, tog.w, tog.h, state.darkSurface ? 13 : 5, 1);
  canvas.drawText(state.darkSurface ? "THEME: DARK" : "THEME: LIGHT", tog.x + 48, tog.y + 13, state.darkSurface ? 1 : 7, 1);

  // Interactive draggable slider track
  canvas.drawText(`SLIDER: ${state.sliderPct}%`, 32, 242, muted, 1);
  const sl = DEMO_PORTAL_BOXES.sliderTrack;
  canvas.fillRect(sl.x, sl.y + 8, sl.w, 8, border);
  const fillW = Math.max(4, Math.round((state.sliderPct / 100) * sl.w));
  canvas.fillRect(sl.x, sl.y + 8, fillW, 8, 5);
  const knobX = Math.max(sl.x, Math.min(sl.x + sl.w - 14, sl.x + fillW - 7));
  canvas.fillRect(knobX, sl.y + 2, 14, 20, 14);
  canvas.strokeRect(knobX, sl.y + 2, 14, 20, 3, 1);

  // 4. Right Scrollable List + Scrollbar + Typed Text Preview
  const list = DEMO_PORTAL_BOXES.listArea;
  canvas.fillRect(list.x, list.y, list.w, list.h, card);
  canvas.strokeRect(list.x, list.y, list.w, list.h, border, 1);
  canvas.drawText(`LIST SCROLL ${state.scrollOffset}/${DEMO_PORTAL_MAX_SCROLL}`, list.x + 12, list.y + 10, ink, 1);

  for (let i = 0; i < DEMO_VISIBLE_ROWS; i += 1) {
    const idx = state.scrollOffset + i;
    const ry = list.y + 28 + i * 28;
    const isSel = idx === state.selectedRow;
    canvas.fillRect(list.x + 10, ry, 158, 22, isSel ? (state.darkSurface ? 12 : 13) : bg);
    canvas.strokeRect(list.x + 10, ry, 158, 22, isSel ? 12 : border, 1);
    const rowLabel =
      state.tab === "desktop"
        ? `WIN ${String(idx + 1).padStart(2, "0")} DEMO`
        : state.tab === "board"
          ? `CARD ${String(idx + 1).padStart(2, "0")} ${idx % 2 === 0 ? "OK" : "TODO"}`
          : `ITEM ${String(idx + 1).padStart(2, "0")} TAP ME`;
    canvas.drawText(rowLabel, list.x + 18, ry + 8, isSel ? (state.darkSurface ? 1 : 3) : ink, 1);
  }

  // Scroll Up / Down buttons & thumb
  const up = DEMO_PORTAL_BOXES.btnScrollUp;
  const dn = DEMO_PORTAL_BOXES.btnScrollDown;
  canvas.fillRect(up.x, up.y, up.w, up.h, bg);
  canvas.strokeRect(up.x, up.y, up.w, up.h, border, 1);
  canvas.drawText("^", up.x + 8, up.y + 9, ink, 1);
  canvas.fillRect(dn.x, dn.y, dn.w, dn.h, bg);
  canvas.strokeRect(dn.x, dn.y, dn.w, dn.h, border, 1);
  canvas.drawText("v", dn.x + 8, dn.y + 8, ink, 1);

  const trackTop = up.y + up.h + 4;
  const trackH = dn.y - 4 - trackTop;
  canvas.fillRect(up.x + 6, trackTop, 10, trackH, border);
  const thumbH = 26;
  const thumbY = trackTop + Math.round((state.scrollOffset / DEMO_PORTAL_MAX_SCROLL) * Math.max(0, trackH - thumbH));
  canvas.fillRect(up.x + 4, thumbY, 14, thumbH, 12);

  // Typed text bar at bottom of list card (aligned with row width, zero overlap with scroll-down button)
  canvas.fillRect(list.x + 10, list.y + 172, 158, 22, bg);
  canvas.strokeRect(list.x + 10, list.y + 172, 158, 22, border, 1);
  const textPreview = state.typedText ? `IN:${state.typedText.slice(-18)}` : `URL:${state.tab.toUpperCase()}`;
  canvas.drawText(textPreview, list.x + 16, list.y + 180, muted, 1);

  // 5. Visual tap ripple feedback & cursor
  if (state.lastTapX !== null && state.lastTapY !== null) {
    const tx = state.lastTapX * DEMO_PORTAL_WIDTH;
    const ty = state.lastTapY * DEMO_PORTAL_HEIGHT;
    canvas.drawCircleRing(tx, ty, 12, 15, 2);
    canvas.drawCircleRing(tx, ty, 5, 5, 2);
  }
  if (state.showCursor) {
    canvas.drawCursor(state.cursorX, state.cursorY);
  }
  return canvas.buf;
}

export interface DemoPortalSnapshot {
  frame: PortalFramePayload;
  state: Readonly<DemoPortalState>;
  itemChanged: boolean;
  frameChanged: boolean;
}

/**
 * Single-source-of-truth engine shared by Mobile demo RPC (`portal.frame` / `portal.input`)
 * and stream (`subscribe("portal")`). Both paths always emit identical real-size PNG frames.
 */
export class DemoPortalEngine {
  private readonly states = new Map<string, DemoPortalState>();
  private readonly cachedFrames = new Map<string, PortalFramePayload>();
  private seq = 1;

  getState(item: PortalItem): DemoPortalState {
    let st = this.states.get(item.id);
    if (!st) {
      st = createInitialState(item);
      this.states.set(item.id, st);
    }
    return st;
  }

  private renderFrame(item: PortalItem, st: DemoPortalState, bumpSeq: boolean): PortalFramePayload {
    const prev = this.cachedFrames.get(item.id);
    const seq = bumpSeq || !prev ? this.seq++ : prev.seq;
    const pngBytes = encodeIndexedPng(DEMO_PORTAL_WIDTH, DEMO_PORTAL_HEIGHT, renderDemoPixels(st, item));
    const url = st.history[st.historyIdx] ?? item.url;
    const frame: PortalFramePayload = {
      portalId: item.id,
      seq,
      mime: "image/png",
      data: demoBytesToBase64(pngBytes),
      width: DEMO_PORTAL_WIDTH,
      height: DEMO_PORTAL_HEIGHT,
      cursorX: st.cursorX,
      cursorY: st.cursorY,
      cursorVisible: st.showCursor,
      ...(url ? { url } : {}),
      title: item.title,
      canGoBack: st.historyIdx > 0,
      canGoForward: st.historyIdx < st.history.length - 1,
      at: Date.now(),
    };
    this.cachedFrames.set(item.id, frame);
    return frame;
  }

  /** Returns the current cached frame (rendering once lazily if absent) for RPC/stream parity. */
  getCurrentFrame(item: PortalItem, bumpSeq = false): PortalFramePayload {
    const st = this.getState(item);
    const cached = this.cachedFrames.get(item.id);
    if (cached && !bumpSeq) return cached;
    return this.renderFrame(item, st, true);
  }

  remove(portalId: string): void {
    this.states.delete(portalId);
    this.cachedFrames.delete(portalId);
  }

  /** Applies any user pointer/wheel/key/text/navigate/config input and re-renders only when needed. */
  applyInput(item: PortalItem, input: PortalInputAction): DemoPortalSnapshot {
    const st = this.getState(item);
    let itemChanged = false;
    let shouldRender = false;

    const switchTab = (nextTab: DemoPortalTab) => {
      st.tab = nextTab;
      const nextUrl = TAB_URLS[nextTab];
      if (st.history[st.historyIdx] !== nextUrl) {
        st.history = [...st.history.slice(0, st.historyIdx + 1), nextUrl];
        st.historyIdx = st.history.length - 1;
      }
      if (item.kind === "browser") {
        item.url = nextUrl;
        item.subtitle = `本地演示模拟 · ${nextUrl}`;
        itemChanged = true;
      }
      st.lastAction = `TAB ${nextTab.toUpperCase()}`;
    };

    const handleTapAt = (nx: number, ny: number, actionLabel: string) => {
      const px = nx * DEMO_PORTAL_WIDTH;
      const py = ny * DEMO_PORTAL_HEIGHT;
      st.cursorX = nx;
      st.cursorY = ny;
      st.lastTapX = nx;
      st.lastTapY = ny;
      st.taps += 1;

      if (hitTest(px, py, DEMO_PORTAL_BOXES.btnReset)) {
        const fresh = createInitialState({ ...item, url: undefined });
        Object.assign(st, fresh, { cursorX: nx, cursorY: ny, lastTapX: nx, lastTapY: ny, lastAction: "RESET" });
        if (item.kind === "browser") {
          item.url = fresh.history[0];
          item.subtitle = `本地演示模拟 · ${fresh.history[0]}`;
          itemChanged = true;
        }
        return;
      }
      if (hitTest(px, py, DEMO_PORTAL_BOXES.tabOverview)) { switchTab("overview"); return; }
      if (hitTest(px, py, DEMO_PORTAL_BOXES.tabBoard)) { switchTab("board"); return; }
      if (hitTest(px, py, DEMO_PORTAL_BOXES.tabDesktop)) { switchTab("desktop"); return; }
      if (hitTest(px, py, DEMO_PORTAL_BOXES.btnIncrement)) {
        st.counter += 1;
        st.lastAction = `COUNT +1 -> ${st.counter}`;
        return;
      }
      if (hitTest(px, py, DEMO_PORTAL_BOXES.btnToggle)) {
        st.darkSurface = !st.darkSurface;
        st.lastAction = st.darkSurface ? "THEME DARK" : "THEME LIGHT";
        return;
      }
      if (hitTest(px, py, DEMO_PORTAL_BOXES.sliderTrack)) {
        st.sliderPct = sliderPctFromPx(px);
        st.lastAction = `SLIDER ${st.sliderPct}%`;
        return;
      }
      if (hitTest(px, py, DEMO_PORTAL_BOXES.btnScrollUp)) {
        st.scrollOffset = Math.max(0, st.scrollOffset - 2);
        st.lastAction = `SCROLL UP ${st.scrollOffset}`;
        return;
      }
      if (hitTest(px, py, DEMO_PORTAL_BOXES.btnScrollDown)) {
        st.scrollOffset = Math.min(DEMO_PORTAL_MAX_SCROLL, st.scrollOffset + 2);
        st.lastAction = `SCROLL DN ${st.scrollOffset}`;
        return;
      }
      if (hitTest(px, py, DEMO_PORTAL_BOXES.listArea)) {
        const relRow = Math.floor((py - (DEMO_PORTAL_BOXES.listArea.y + 28)) / 28);
        if (relRow >= 0 && relRow < DEMO_VISIBLE_ROWS) {
          st.selectedRow = Math.min(DEMO_TOTAL_ROWS - 1, st.scrollOffset + relRow);
          st.lastAction = `ROW ${String(st.selectedRow + 1).padStart(2, "0")}`;
          return;
        }
      }
      st.lastAction = `${actionLabel} (${Math.round(px)},${Math.round(py)})`;
    };

    switch (input.type) {
      case "pointer": {
        shouldRender = true;
        const nx = clamp01(input.nx);
        const ny = clamp01(input.ny);
        const px = nx * DEMO_PORTAL_WIDTH;
        const py = ny * DEMO_PORTAL_HEIGHT;
        if (input.action === "move") {
          st.cursorX = nx;
          st.cursorY = ny;
          if (st.pointerDown && st.dragKind === "slider") {
            st.sliderPct = sliderPctFromPx(px);
            st.lastAction = `DRAG ${st.sliderPct}%`;
          } else if (st.pointerDown && st.dragKind === "list") {
            const deltaRows = Math.round((st.dragStartY - py) / 22);
            st.scrollOffset = Math.max(0, Math.min(DEMO_PORTAL_MAX_SCROLL, st.dragStartScroll + deltaRows));
            st.lastAction = `DRAG SCROLL ${st.scrollOffset}`;
          }
        } else if (input.action === "down") {
          st.cursorX = nx;
          st.cursorY = ny;
          st.pointerDown = true;
          if (hitTest(px, py, DEMO_PORTAL_BOXES.sliderTrack)) {
            st.dragKind = "slider";
            st.sliderPct = sliderPctFromPx(px);
            st.lastAction = `DRAG ${st.sliderPct}%`;
          } else if (hitTest(px, py, DEMO_PORTAL_BOXES.listArea)) {
            st.dragKind = "list";
            st.dragStartY = py;
            st.dragStartScroll = st.scrollOffset;
          } else {
            st.dragKind = "none";
          }
        } else if (input.action === "drag") {
          st.cursorX = nx;
          st.cursorY = ny;
          if (st.dragKind === "slider" || hitTest(px, py, DEMO_PORTAL_BOXES.sliderTrack)) {
            st.dragKind = "slider";
            st.sliderPct = sliderPctFromPx(px);
            st.lastAction = `DRAG ${st.sliderPct}%`;
          } else if (st.dragKind === "list" || hitTest(px, py, DEMO_PORTAL_BOXES.listArea)) {
            if (st.dragKind !== "list") {
              st.dragKind = "list";
              st.dragStartY = py;
              st.dragStartScroll = st.scrollOffset;
            }
            const deltaRows = Math.round((st.dragStartY - py) / 22);
            st.scrollOffset = Math.max(0, Math.min(DEMO_PORTAL_MAX_SCROLL, st.dragStartScroll + deltaRows));
            st.lastAction = `DRAG SCROLL ${st.scrollOffset}`;
          } else {
            st.lastTapX = nx;
            st.lastTapY = ny;
            st.lastAction = `DRAG (${Math.round(px)},${Math.round(py)})`;
          }
        } else if (input.action === "up") {
          st.cursorX = nx;
          st.cursorY = ny;
          st.pointerDown = false;
          st.dragKind = "none";
        } else if (input.action === "click" || input.action === "dblclick") {
          handleTapAt(nx, ny, input.action === "dblclick" ? "DBL" : "TAP");
        }
        break;
      }
      case "wheel": {
        shouldRender = true;
        st.cursorX = clamp01(input.nx);
        st.cursorY = clamp01(input.ny);
        const step = input.deltaY > 0 ? Math.max(1, Math.round(input.deltaY / 60)) : input.deltaY < 0 ? Math.min(-1, Math.round(input.deltaY / 60)) : 0;
        st.scrollOffset = Math.max(0, Math.min(DEMO_PORTAL_MAX_SCROLL, st.scrollOffset + step));
        st.lastAction = `WHEEL ${st.scrollOffset}/${DEMO_PORTAL_MAX_SCROLL}`;
        break;
      }
      case "text": {
        if (input.text) {
          shouldRender = true;
          st.typedText = `${st.typedText}${input.text}`.slice(-48);
          st.lastAction = `TEXT ${input.text.slice(0, 12)}`;
        }
        break;
      }
      case "key": {
        shouldRender = true;
        if (input.key === "Backspace") {
          st.typedText = st.typedText.slice(0, -1);
        } else if (input.key === "Escape") {
          st.typedText = "";
        } else if (input.key === "ArrowDown" || input.key === "PageDown") {
          st.scrollOffset = Math.min(DEMO_PORTAL_MAX_SCROLL, st.scrollOffset + 2);
        } else if (input.key === "ArrowUp" || input.key === "PageUp") {
          st.scrollOffset = Math.max(0, st.scrollOffset - 2);
        } else if (input.key.length === 1) {
          st.typedText = `${st.typedText}${input.key}`.slice(-48);
        }
        st.lastAction = `KEY ${input.key}`;
        break;
      }
      case "navigate": {
        if (input.action === "goto" && input.url) {
          const clean = input.url.trim();
          if (clean) {
            shouldRender = true;
            st.history = [...st.history.slice(0, st.historyIdx + 1), clean];
            st.historyIdx = st.history.length - 1;
            if (clean.includes("board")) st.tab = "board";
            else if (clean.includes("desktop")) st.tab = "desktop";
            else st.tab = "overview";
            item.url = clean;
            item.subtitle = `本地演示模拟 · ${clean}`;
            itemChanged = true;
            st.lastAction = `GOTO ${clean.slice(0, 16)}`;
          }
        } else if (input.action === "back" && st.historyIdx > 0) {
          shouldRender = true;
          st.historyIdx -= 1;
          const prevUrl = st.history[st.historyIdx]!;
          item.url = prevUrl;
          item.subtitle = `本地演示模拟 · ${prevUrl}`;
          st.tab = prevUrl.includes("board") ? "board" : prevUrl.includes("desktop") ? "desktop" : "overview";
          itemChanged = true;
          st.lastAction = "NAV BACK";
        } else if (input.action === "forward" && st.historyIdx < st.history.length - 1) {
          shouldRender = true;
          st.historyIdx += 1;
          const fwdUrl = st.history[st.historyIdx]!;
          item.url = fwdUrl;
          item.subtitle = `本地演示模拟 · ${fwdUrl}`;
          st.tab = fwdUrl.includes("board") ? "board" : fwdUrl.includes("desktop") ? "desktop" : "overview";
          itemChanged = true;
          st.lastAction = "NAV FWD";
        } else if (input.action === "reload") {
          shouldRender = true;
          st.lastAction = "RELOAD";
        }
        break;
      }
      case "config": {
        // Ignore telemetry/lifecycle configs (viewerLog, viewerHidden, fps/quality tuning) unless
        // a visual state changed or an explicit keyframe was requested.
        if (typeof input.showCursor === "boolean" && input.showCursor !== st.showCursor) {
          st.showCursor = input.showCursor;
          shouldRender = true;
        }
        if (input.keyframe === true) {
          st.lastAction = st.lastAction || "READY";
          shouldRender = true;
        }
        break;
      }
      case "ack":
      case "viewport":
      case "clipboard":
      case "promptPermission":
      default:
        // Never re-encode or push a new frame on frame ACKs or non-visual control messages
        // (doing so causes an infinite frame -> ack -> frame CPU feedback loop).
        break;
    }

    if (!shouldRender) {
      return { frame: this.getCurrentFrame(item, false), state: { ...st }, itemChanged, frameChanged: false };
    }
    const frame = this.renderFrame(item, st, true);
    return { frame, state: { ...st }, itemChanged, frameChanged: true };
  }
}
