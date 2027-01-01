import type { BrowserCursorOverlay } from "./browserSpaceTypes.ts";

export type ComputerUsePlatform = "macos" | "windows" | "linux" | "android";
export type ComputerUseRuntimeMode = "pure-swift" | "node" | "native";
export type ComputerUseMode = "background" | "foreground" | "agent-desktop";
export type ComputerUseOwnership = "agentWorking" | "agentHandoff" | "user" | "stoppedByPerson";

export interface ComputerUseUpstreamInfo {
  name: string;
  author: string;
  repoUrl: string;
  license: string;
  version: string;
}

export interface ComputerUseDeviceSummary {
  id: string;
  kind: "host" | "android";
  label: string;
  platform: ComputerUsePlatform;
  arch?: string;
  serial?: string;
  apiLevel?: number;
  online: boolean;
  supported: boolean;
  backgroundControl: boolean;
  agentDesktop: boolean;
  note?: string;
}

export interface ComputerUseSessionSummary {
  sessionId: string;
  portalId?: string;
  target: string;
  platform: ComputerUsePlatform;
  mode: ComputerUseMode;
  ownership: ComputerUseOwnership;
  agentKey?: string;
  targetApp?: string;
  windowId?: string;
  displayId?: string;
  androidSerial?: string;
  statusText?: string;
  handoffReason?: string;
  stopCode?: "STOPPED_BY_PERSON" | "USER_STOPPED";
  createdAt: number;
  updatedAt: number;
}

export interface PortalComputerUseState {
  sessionId: string;
  platform: ComputerUsePlatform;
  mode: ComputerUseMode;
  ownership: ComputerUseOwnership;
  targetApp?: string;
  windowId?: string;
  displayId?: string;
  androidSerial?: string;
  statusText?: string;
  handoffReason?: string;
  stopCode?: "STOPPED_BY_PERSON" | "USER_STOPPED";
  consentPending?: {
    app: string;
    windowTitle?: string;
    requiresMove: boolean;
    expiresAt: number;
  };
  cursor?: BrowserCursorOverlay;
  upstreamVersion?: string;
  upstreamRepoUrl?: string;
}
