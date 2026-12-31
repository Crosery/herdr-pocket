export type BrowserSpaceOwnership = "user" | "agentWorking" | "agentHandoff";
export type BrowserSpaceOwner = "ai" | "user";
export type BrowserSpaceAuthState = "anonymous" | "opening" | "ready" | "needs_human" | "denied";
export type BrowserLoadState = "domcontentloaded" | "load" | "networkidle";

export interface BrowserTimelineNetworkItem {
  method: string;
  url: string;
  status?: number;
  durationMs?: number;
  failed?: boolean;
  resourceType?: string;
}

export interface BrowserTimelineEntry {
  actionId: string;
  op: string;
  page: string;
  pageEpoch: number;
  startedAt: number;
  durationMs: number;
  ok: boolean;
  code?: string;
  error?: string;
  target?: string;
  url?: string;
  frameSeq?: number;
  ownership: BrowserSpaceOwnership;
  networkCount: number;
  networkFailedCount: number;
  networkSample: BrowserTimelineNetworkItem[];
  consoleErrors: string[];
}

export type BrowserFinishDisposition = "destroy" | "keep_for_user" | "save_and_close";

export interface BrowserSpaceOverviewEntry {
  spaceId: string;
  name: string;
  domain: string;
  url: string;
  title: string;
  ownership: BrowserSpaceOwnership;
  owner?: BrowserSpaceOwner;
  pinned?: boolean;
  hibernated?: boolean;
  hibernatedAt?: number;
  lastUsedAt?: number;
  profileMode: "persistent" | "ephemeral";
  profileId: string;
  authState?: BrowserSpaceAuthState;
  pageCount: number;
  idleMs: number;
  createdAt: number;
}

export interface BrowserSavedStateReceipt {
  domain: string;
  url: string;
  title: string;
  profileId: string;
  cookiesPersisted: boolean;
  savedAt: number;
}

export type BrowserActOp =
  | "spaces"
  | "open"
  | "navigate"
  | "back"
  | "forward"
  | "reload"
  | "snapshot"
  | "describe"
  | "timeline"
  | "click"
  | "dblclick"
  | "hover"
  | "fill"
  | "type"
  | "select"
  | "press"
  | "scroll"
  | "drag"
  | "upload"
  | "dialog"
  | "wait"
  | "verify"
  | "eval"
  | "fetch"
  | "cdp"
  | "screenshot"
  | "tabs"
  | "net_list"
  | "net_body"
  | "net_wait"
  | "net_clear"
  | "handoff"
  | "takeover"
  | "resume"
  | "finish"
  | "pin"
  | "hibernate"
  | "clean_idle"
  | "popout"
  | "import_cookies"
  | "doctor"
  | "batch"
  | "visual_tags"
  | "visual_diff"
  | "key_down"
  | "key_up"
  | "mouse_down"
  | "mouse_up"
  | "mouse_move";

export interface BrowserCursorOverlay {
  x: number;
  y: number;
  fromX?: number;
  fromY?: number;
  viewportW: number;
  viewportH: number;
  box?: { x: number; y: number; width: number; height: number };
  label?: string;
  op?: string;
  at: number;
}

export interface BrowserNetworkEntry {
  requestId: string;
  seq: number;
  method: string;
  url: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  startedAt: number;
  durationMs?: number;
  encodedDataLength?: number;
  fromCache?: boolean;
  failed?: boolean;
  errorText?: string;
  completed: boolean;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string;
}

export interface BrowserNetworkBodyResult {
  requestId: string;
  url: string;
  status?: number;
  mimeType?: string;
  base64Encoded: boolean;
  body: string;
  truncated?: boolean;
  savedPath?: string;
  json?: unknown;
}

export interface BrowserSpacePageSummary {
  label: string;
  pageId?: string;
  title: string;
  url: string;
  origin?: string;
  active?: boolean;
  targetId?: string;
  portalId?: string;
  openedBy?: "agent" | "user" | "popup";
  networkCount?: number;
  canGoBack?: boolean;
  canGoForward?: boolean;
  snapshotId?: string;
  documentGeneration?: number;
}

export interface BrowserSpaceSummary {
  id: string;
  name: string;
  kind: "user" | "ai";
  ownership: BrowserSpaceOwnership;
  owner?: BrowserSpaceOwner;
  pinned?: boolean;
  hibernated?: boolean;
  hibernatedAt?: number;
  lastUsedAt?: number;
  statusText?: string;
  handoffReason?: string;
  activePage?: string;
  portalId?: string;
  hostId?: string;
  profileId?: string;
  profileLabel?: string;
  authState?: BrowserSpaceAuthState;
  authBlackout?: boolean;
  ownerAgentId?: string;
  revision?: number;
  previewDataUrl?: string;
  networkCount?: number;
  cursor?: BrowserCursorOverlay;
  headed?: boolean;
  createdAt?: number;
  updatedAt?: number;
  pages: BrowserSpacePageSummary[];
}
