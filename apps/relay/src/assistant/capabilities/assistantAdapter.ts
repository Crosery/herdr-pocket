/**
 * Thin adapter bridging `Assistant` runtime instances to `AppCapabilityRegistry`
 * and computing canonical `CapabilityCallerContext` across every channel
 * (desktop, mobile, Feishu DM/group, companion phone, voice, background wake).
 */
import type { AssistantItem, AssistantOrigin } from "@herdr-pocket/protocol";
import { isVerifiedOwnerDirectItem, getVerifiedOwnerActor } from "../directOwnerChat.ts";
import { AppCapabilityRegistry } from "./registry.ts";
import {
  createAssistantsCapabilityModule,
  createFeishuCapabilityModule,
  createSpacesAgentsCapabilityModule,
  createTasksCapabilityModule,
} from "./coreDomainsA.ts";
import {
  createDevicesBrowserCapabilityModule,
  createMemoryCapabilityModule,
  createPartnersSettingsCapabilityModule,
  createPluginsSkillsCapabilityModule,
  createQuotasAccountsCapabilityModule,
} from "./coreDomainsB.ts";
import type { AppCapabilityServices, CapabilityCallerContext, CapabilityModule } from "./types.ts";

export function createCoreCapabilityModules(): CapabilityModule[] {
  return [
    createAssistantsCapabilityModule(),
    createFeishuCapabilityModule(),
    createSpacesAgentsCapabilityModule(),
    createTasksCapabilityModule(),
    createMemoryCapabilityModule(),
    createQuotasAccountsCapabilityModule(),
    createPluginsSkillsCapabilityModule(),
    createDevicesBrowserCapabilityModule(),
    createPartnersSettingsCapabilityModule(),
  ];
}

export function createAssistantCapabilityRegistry(services: AppCapabilityServices): AppCapabilityRegistry {
  return new AppCapabilityRegistry(services, createCoreCapabilityModules());
}

export interface TurnAuthorityInput {
  readonly occasion: string;
  readonly origin?: AssistantOrigin;
  readonly senderRole?: "owner" | "external" | "system";
  readonly isBackgroundTask?: boolean;
  readonly userQuery?: string;
  readonly askFirst: boolean;
  readonly humanApproved?: boolean;
  readonly isExternalPartition?: boolean;
  /** Immutable triggering user item captured at turn ingress (prevents mid-turn external IM arrivals from hijacking authority). */
  readonly userItem?: AssistantItem;
  readonly items: readonly AssistantItem[];
}

/**
 * Single source of truth for deriving `CapabilityCallerContext` from a live Assistant turn.
 * - Authenticated paired app DM (`app` / `desktop` / `mobile` / `call`): trusted owner.
 * - Paired Feishu / IM owner DM (`senderRole === "owner" && chatType === "dm"`): trusted owner.
 * - External contact, group chat, tea peer, or unverified channel: strictly external non-owner.
 */
export function resolveAssistantTurnAuthority(input: TurnAuthorityInput): CapabilityCallerContext {
  const latestUser = input.userItem ?? [...input.items].reverse().find((it) => it.role === "user");
  const origin = input.origin ?? latestUser?.origin;
  const rawChannel = input.occasion === "call"
    ? "voice"
    : (origin?.channel ?? "app");
  const chatType: CapabilityCallerContext["chatType"] =
    input.occasion === "call"
      ? "dm"
      : (origin?.chatType ?? "dm");

  // System-originated turns NEVER elevate to verified owner authority.
  if (input.senderRole === "system") {
    return {
      verifiedOwner: false,
      senderRole: "system",
      channel: rawChannel,
      chatType,
      isExternal: true,
      isSyntheticWake: true,
      askFirst: input.askFirst,
      humanApproved: false,
      userQuery: input.userQuery ?? latestUser?.text,
      actor: origin?.senderId ?? origin?.sender,
    };
  }

  // External partition or non-owner IM sender is ALWAYS untrusted external.
  if (input.isExternalPartition || rawChannel === "tea" || input.senderRole === "external") {
    return {
      verifiedOwner: false,
      senderRole: "external",
      channel: rawChannel,
      chatType,
      isExternal: true,
      isSyntheticWake: input.isBackgroundTask === true,
      askFirst: input.askFirst,
      humanApproved: false,
      userQuery: input.userQuery ?? latestUser?.text,
      actor: origin?.senderId ?? origin?.sender,
    };
  }

  // Paired IM owner DM (e.g. Feishu owner DM verified by FeishuBridge ownerOpenId).
  if (rawChannel !== "app" && rawChannel !== "voice") {
    const isOwnerDm = input.senderRole === "owner" && chatType === "dm";
    return {
      verifiedOwner: isOwnerDm,
      senderRole: isOwnerDm ? "owner" : (input.senderRole ?? "external"),
      channel: rawChannel,
      chatType,
      isExternal: !isOwnerDm,
      isSyntheticWake: input.isBackgroundTask === true,
      askFirst: input.askFirst,
      humanApproved: isOwnerDm ? input.humanApproved === true : false,
      userQuery: input.userQuery ?? latestUser?.text,
      actor: origin?.senderId ?? origin?.sender,
    };
  }

  // App (desktop / mobile) or Voice call on paired relay owner channel.
  const isSyntheticWake =
    input.isBackgroundTask === true ||
    input.occasion === "woken" ||
    input.occasion === "scheduled_task" ||
    input.occasion === "goal_background" ||
    input.occasion === "background_review";
  const hasSignedViewerSession = latestUser ? isVerifiedOwnerDirectItem(latestUser) : false;
  // Paired desktop/mobile viewer items record `origin: { channel: "app", chatType: "dm", sender: device.name, direction: "inbound" }`
  // (system / external / tea / synthetic wakes are already rejected above).
  const hasViewerOrigin =
    !origin ||
    (origin.channel === "app" &&
      origin.chatType === "dm" &&
      (origin.direction === undefined || origin.direction === "inbound"));
  const verifiedOwner = !isSyntheticWake && (input.occasion === "call" || hasSignedViewerSession || hasViewerOrigin);

  return {
    verifiedOwner,
    senderRole: verifiedOwner ? "owner" : "external",
    channel: rawChannel,
    chatType,
    isExternal: !verifiedOwner,
    isSyntheticWake,
    askFirst: input.askFirst,
    humanApproved: verifiedOwner ? input.humanApproved === true : false,
    userQuery: input.userQuery ?? latestUser?.text,
    actor: (latestUser ? getVerifiedOwnerActor(latestUser) : undefined) ?? latestUser?.sourceDevice?.viewerDeviceId,
  };
}
