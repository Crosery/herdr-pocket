/**
 * Typed IPC, lifecycle, and zero-copy surface protocol shared between
 * `plugins/pocket/ai-browser/cef` (the standalone CEF 158 native engine),
 * `apps/desktop` (Tauri native surface host + React UI), and `apps/hostd` (CDP AI browser engine).
 */

export const CEF_PLUGIN_ID = "ai-browser" as const;
export const CEF_ENGINE_VERSION = "0.1.1" as const;
export const CEF_CHROMIUM_MAJOR = 158 as const;
export const CEF_BRIDGE_FILENAME = "cef-bridge.json" as const;
export const CEF_SHM_MAGIC = 0x4850_4346; // "HPCF"
export const CEF_SHM_HEADER_BYTES = 64;
/** Header offset of `ui_seq` (u32): bumped when the tab's UI state changes; then read `GET /v1/tabs/{id}/ui`. */
export const CEF_SHM_UI_SEQ_OFFSET = 44;
/** Header offset of the page's cursor (u32, `CefCursorKind`; `0` = not set yet). */
export const CEF_SHM_CURSOR_OFFSET = 48;

/** Cursor the page asks for, published in the SHM header for the host to apply natively. */
export enum CefCursorKind {
  Arrow = 1,
  Hand = 2,
  IBeam = 3,
  Crosshair = 4,
  ResizeLeftRight = 5,
  ResizeUpDown = 6,
  NotAllowed = 7,
  Move = 8,
  VerticalText = 9,
  ContextMenu = 10,
  Alias = 11,
  Copy = 12,
  None = 13,
}

export type CefSurfaceTransport = "iosurface" | "shm-bgra" | "windowed";

export interface CefBridgeFile {
  version: string;
  cefVersion: string;
  chromiumVersion: string;
  pid: number;
  controlPort: number;
  cdpPort: number;
  cdpWsUrl: string;
  token: string;
  surfaceSocket?: string;
  machService?: string;
  profileDir: string;
  updatedAt: number;
}

export interface CefEngineHealth {
  ok: true;
  version: string;
  cefVersion: string;
  chromiumVersion: string;
  pid: number;
  cdpPort: number;
  cdpWsUrl: string;
  gpuAccelerated: boolean;
  transport: CefSurfaceTransport;
  profileDir: string;
  tabCount: number;
  tabs: CefTabSummary[];
}

export interface CefTabSummary {
  tabId: string;
  spaceId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  width: number;
  height: number;
  dpr: number;
  windowed: boolean;
  ephemeral: boolean;
  shmPath?: string;
  targetId?: string;
  frameSeq: number;
  /** Set on popup windows a page opened (`window.open`, keeps `window.opener`); they belong to that tab. */
  openerTabId?: string;
}

export interface CefContextMenuItem {
  commandId: number;
  kind: "command" | "check" | "radio" | "separator" | "submenu";
  label: string;
  enabled: boolean;
  checked: boolean;
  visible: boolean;
  items?: CefContextMenuItem[];
}

/** Something on the page waiting for the person. Off-screen tabs only; windowed tabs use Chromium's own UI. */
export type CefPrompt = { id: number } & (
  | {
      kind: "contextMenu";
      x: number;
      y: number;
      linkUrl?: string;
      srcUrl?: string;
      selectionText?: string;
      editable: boolean;
      items: CefContextMenuItem[];
    }
  | {
      kind: "file";
      mode: "open" | "openMultiple" | "openFolder" | "save";
      title?: string;
      defaultPath?: string;
    }
  | {
      kind: "jsDialog";
      dialogType: "alert" | "confirm" | "prompt" | "beforeunload";
      origin?: string;
      message: string;
      defaultText?: string;
      isReload?: boolean;
    }
);

export interface CefDownload {
  id: number;
  /** The space's own tab (downloads from popups report through their opener). */
  tabId: string;
  url: string;
  name: string;
  path: string;
  receivedBytes: number;
  totalBytes: number;
  /** `-1` while the size is unknown. */
  percent: number;
  state: "progress" | "complete" | "canceled" | "interrupted";
}

/**
 * `GET /v1/tabs/{id}/ui[?claim=1]`. Claiming keeps the open prompt alive; a prompt nobody claims
 * within 10 seconds is cancelled, so a page never hangs on a dialog no one can see.
 */
export interface CefTabUiState {
  uiSeq: number;
  cursor: CefCursorKind | 0;
  ime: { x: number; y: number; width: number; height: number } | null;
  prompt: CefPrompt | null;
  downloads: CefDownload[];
}

/** `POST /v1/tabs/{id}/ui/resolve` (409 when the prompt is no longer open). */
export interface CefResolvePromptRequest {
  id: number;
  cancel?: boolean;
  /** Context menu: the picked item. */
  commandId?: number;
  /** File chooser: the chosen paths. */
  paths?: string[];
  /** JS dialog: OK (`true`) or Cancel, and the text typed into `prompt()`. */
  accept?: boolean;
  text?: string;
}

/** `POST /v1/tabs/{id}/devtools`: opens DevTools in its own window, optionally inspecting a point. */
export interface CefDevToolsRequest {
  x?: number;
  y?: number;
}

export interface CefCreateTabRequest {
  tabId?: string;
  spaceId?: string;
  url?: string;
  width?: number;
  height?: number;
  dpr?: number;
  windowed?: boolean;
  ephemeral?: boolean;
}

export interface CefResizeTabRequest {
  width: number;
  height: number;
  dpr?: number;
}

export interface CefNavigateTabRequest {
  url?: string;
  back?: boolean;
  forward?: boolean;
  reload?: boolean;
  stop?: boolean;
}

export type CefInputEvent =
  | {
      type: "mouseMove";
      x: number;
      y: number;
      modifiers?: number;
      leave?: boolean;
    }
  | {
      type: "mouseClick";
      x: number;
      y: number;
      button: "left" | "right" | "middle";
      up: boolean;
      clickCount?: number;
      modifiers?: number;
    }
  | {
      type: "mouseWheel";
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
      modifiers?: number;
    }
  | {
      type: "key";
      kind: "down" | "up" | "char";
      windowsKeyCode: number;
      nativeKeyCode?: number;
      character?: string;
      unmodifiedCharacter?: string;
      modifiers?: number;
    }
  | {
      type: "imeComposition";
      text: string;
      selectionFrom?: number;
      selectionTo?: number;
    }
  | {
      type: "imeCommit";
      text: string;
    }
  | {
      type: "imeCancel";
    }
  | {
      type: "focus";
      focused: boolean;
    };

export interface CefCookieInput {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expires?: number;
  sameSite?: "unspecified" | "no_restriction" | "lax" | "strict";
}

export interface CefRuntimeInstallStatus {
  installed: boolean;
  running: boolean;
  source: "installed" | "dev" | "none";
  installDir: string;
  binaryPath?: string;
  engineVersion?: string;
  cefVersion?: string;
  chromiumVersion?: string;
  cdpPort?: number;
  cdpWsUrl?: string;
  downloading: boolean;
  progress: number;
  stage?: string;
  error?: string;
}

/** Platform asset naming convention for standalone CEF plugin releases. */
export function cefPluginAssetName(
  engineVersion: string,
  platform: "macos-arm64" | "macos-x64" | "windows-x64" | "linux-x64",
): string {
  const ext = platform.startsWith("windows") ? "zip" : "tar.gz";
  return `herdr-pocket-cef-${engineVersion}-${platform}.${ext}`;
}
