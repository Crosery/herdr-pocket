import type { BrowserSpaceOwnership } from "@herdr-pocket/protocol";

export interface BrowserSpaceTab {
  id: string;
  label?: string;
  title: string;
  url: string;
  pinned?: boolean;
  openedBy?: "user" | "agent";
}

export interface BrowserSpace {
  id: string;
  name: string;
  kind: "user" | "ai";
  ownership: BrowserSpaceOwnership;
  pinned?: boolean;
  lifetime?: "workbench" | "legacy" | "retained";
  statusText?: string;
  handoffReason?: string;
  /** In-memory live screenshot data URL (`data:image/jpeg;base64,...`) — never persisted to localStorage. */
  previewDataUrl?: string;
  activeTabId: string;
  tabs: BrowserSpaceTab[];
}

export interface BrowserSpacesState {
  recent?: BrowserSpace[];
  spaces: BrowserSpace[];
  activeSpaceId: string;
  bookmarks: Array<{ url: string; title: string }>;
}
