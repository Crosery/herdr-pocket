import {
  ASSISTANT_FIVE_LAYER_LIMITS,
  BOT_EXECUTION_MODES,
  UNBOUND_BOT_REPO,
  buildAutoFailoverCandidates,
  type AssistantItem,
  type BotThinkingEffort,
} from "@herdr-pocket/protocol";
type BotExecutionMode = (typeof BOT_EXECUTION_MODES)[number];
import type { AssistantHost } from "./assistantPorts.ts";
import { AcpDeviceRouter } from "./acpDeviceRouter.ts";
import type { ProjectBotRuntime } from "./projectBotRuntime.ts";
import type { CollaborationServices } from "./collaborationServices.ts";
import type { CollabBotModels } from "./collabBotModelResolver.ts";
import { projectChatRequest, runProjectChat } from "./projectChat.ts";
import { collabBotOperation } from "./collabBotToolCatalog.ts";
import { isVerifiedOwnerDirectItem } from "./directOwnerChat.ts";
import { evaluateCapabilityAuthority } from "./capabilities/authority.ts";
import { toPublicCollabBotSummary } from "./capabilities/coreDomainsA.ts";
import type { CapabilityCallerContext } from "./capabilities/types.ts";

type Owner = { runtime: ProjectBotRuntime; host: NonNullable<CollaborationServices["host"]>; items: () => readonly AssistantItem[] };
type CollabModelHost = Owner["host"] & Pick<AssistantHost, "acpHarnesses" | "resolveAcpHarnesses">;

export type CollabTargets = Pick<CollabBotModels, "target" | "providerLabels">;
export type CollabBotTurnAuthority = CapabilityCallerContext;

/** Bind live services, not a snapshot of provider credentials or a second configuration store. */
export function collabModels(host: CollabModelHost, deps: CollabTargets & Pick<CollabBotModels, "main" | "vault">
  & Pick<CollabBotModels["acp"], "registerStream" | "onEvent">): CollabBotModels {
  const { registerStream, onEvent, ...models } = deps;
  return {
    ...models,
    providerLabels: () => (models.providerLabels?.() ?? []).map(({ id, label }) => ({ id, label })),
    devices: () => host.devices(),
    createMainAcpRouter: (resolveConfig, isAutoFailoverEnabled) => {
      const route = new AcpDeviceRouter(host as AssistantHost, true);
      return {
        resolveHostDevice: (cfg, signal) => route.resolve(cfg, signal),
        currentOwner: (device, cfg) => route.valid(device, cfg, resolveConfig()),
        resolveAutoFallbacks: async (deviceId, primaryHarness) => {
          const cached = route.directory(deviceId) ?? host.acpHarnesses?.(deviceId);
          const harnesses = cached && cached.length > 0 ? cached : (await host.resolveAcpHarnesses?.(deviceId)) ?? [];
          return buildAutoFailoverCandidates({ primaryHarness, harnesses, autoFailover: isAutoFailoverEnabled() });
        },
      };
    },
    acp: {
      registerStream,
      ...(onEvent ? { onEvent } : {}),
      timeoutMs: ASSISTANT_FIVE_LAYER_LIMITS.defaultSubagentTimeoutMs,
      callAcpPrompt: (id, params, timeout) => host.call(id, "acp.prompt", params, timeout),
      callAcpCancel: (id, params, timeout) => host.call(id, "acp.cancel", params, timeout),
    },
  };
}

function formatReadOnlyCollabBotList(runtime: ProjectBotRuntime) {
  const { bots, activeProjectId } = runtime.listBots();
  const summaries = bots.map(toPublicCollabBotSummary);
  const text = summaries.length
    ? summaries.map((b) => `「${b.name}」${b.spaceName ? ` · 「${b.spaceName}」` : ""}${b.enabled ? "" : "（已停用）"}`).join("\n")
    : "还没有协作助理。告诉我名字就能创建，也可以指定工作区。";
  return {
    out: JSON.stringify({ tool: "collab_bot_list", outcome: "verified", text, bots: summaries, activeProjectId }),
    step: "查看协作助理",
  };
}

function isImplicitOwnerAppRead(items: readonly AssistantItem[]): boolean {
  const latestUser = [...items].reverse().find((it) => it.role === "user");
  if (!latestUser) return true;
  if (isVerifiedOwnerDirectItem(latestUser)) return true;
  if (!latestUser.origin) return true;
  return (
    latestUser.origin.channel === "app" &&
    latestUser.origin.chatType === "dm" &&
    (latestUser.origin.direction === undefined || latestUser.origin.direction === "inbound")
  );
}

/** Owned by one Assistant; closing it revokes access to pending owner messages. */
export class CollabBotCrudScope {
  private owner?: Owner;
  bind(owner: Owner) { this.owner = owner; }
  close() { this.owner = undefined; }

  /**
   * Risk-tiered owner authority for collaboration bot tools:
   * - `collab_bot_list` (`risk: "read"`): unconditionally allowed for verified paired owner
   *   sessions across desktop, mobile, and Feishu owner DM regardless of exact wording.
   * - Write/destructive operations: preserve strict paired-owner authority, existing
   *   `projectChat` ticket/confirmation semantics when explicitly phrased, and allow
   *   verified paired owner direct commands while blocking external/untrusted callers.
   */
  async execute(
    tool: string,
    args: Record<string, unknown>,
    askFirst: boolean,
    authority?: CollabBotTurnAuthority,
  ) {
    const owner = this.owner;
    if (!owner) return;
    const { runtime, host, items } = owner;
    const allItems = items();

    // 1. Read-only list: NEVER false-block verified paired owners due to natural wording.
    if (tool === "collab_bot_list") {
      const trustedOwnerRead = authority
        ? evaluateCapabilityAuthority({ name: tool, risk: "read", ownerOnly: true }, authority).allowed
        : isImplicitOwnerAppRead(allItems);
      if (!trustedOwnerRead) return;
      const request = projectChatRequest(runtime, allItems);
      if (request && collabBotOperation(request.request)?.name === tool && !authority) {
        const current = () => this.owner === owner && items().filter((i) => i.role === "user").at(-1) === request.item;
        const receipt = await runProjectChat({ runtime, host, current, reviewRequired: () => askFirst }, request);
        if (receipt.outcome === "verified") {
          return { out: JSON.stringify(receipt), step: receipt.operation?.runningTitle ?? "查看协作助理" };
        }
      }
      return formatReadOnlyCollabBotList(runtime);
    }

    // 2. Exact-grammar projectChat request: preserve ticket + confirmation invariants 100%.
    const request = projectChatRequest(runtime, allItems);
    if (request && collabBotOperation(request.request)?.name === tool) {
      const command = request.request;
      if ("name" in command && args.name !== command.name) return;
      const current = () => this.owner === owner && items().filter((i) => i.role === "user").at(-1) === request.item;
      const receipt = await runProjectChat({ runtime, host, current, reviewRequired: () => askFirst }, request);
      if (receipt.outcome !== "unverified" || !authority?.verifiedOwner || authority.isExternal || authority.channel === "app") {
        return { out: JSON.stringify(receipt), step: receipt.operation?.runningTitle ?? "管理协作助理" };
      }
    }

    // 3. Natural-language verified owner write / human-approved destructive delete.
    if (!authority) return;
    if (tool === "collab_bot_delete") {
      if (!authority.humanApproved) return;
      const delDecision = evaluateCapabilityAuthority({ name: tool, risk: "destructive", ownerOnly: true }, authority);
      if (!delDecision.allowed) return;
      const targetRef = typeof args.name === "string" ? args.name.trim() : "";
      if (!targetRef) return { out: JSON.stringify({ ok: false, error: "请提供要删除的协作助理名称或 ID。" }), step: "删除协作助理" };
      const allBots = runtime.listBots().bots;
      const exact = allBots.filter((b) => b.projectId === targetRef || b.name === targetRef);
      const lower = targetRef.toLowerCase();
      const matched = exact.length > 0 ? exact : allBots.filter((b) => b.name.toLowerCase() === lower || b.projectId.toLowerCase() === lower);
      if (matched.length === 0) {
        return { out: JSON.stringify({ ok: false, errorCode: "not_found", error: `未找到协作助理「${targetRef}」。` }), step: "删除协作助理" };
      }
      if (matched.length > 1) {
        return { out: JSON.stringify({ ok: false, errorCode: "ambiguous", error: `存在多位名为「${targetRef}」的协作助理，请指定唯一 ID。` }), step: "删除协作助理" };
      }
      const targetBot = matched[0]!;
      const removed = runtime.deleteBot(targetBot.projectId);
      if (!removed) {
        return { out: JSON.stringify({ ok: false, errorCode: "delete_failed", error: `删除协作助理「${targetBot.name}」失败。` }), step: "删除协作助理" };
      }
      return {
        out: JSON.stringify({
          tool,
          outcome: "verified",
          deleted: true,
          projectId: targetBot.projectId,
          name: targetBot.name,
          text: `已删除协作助理「${targetBot.name}」。`,
        }),
        step: "删除协作助理",
      };
    }
    const decision = evaluateCapabilityAuthority({ name: tool, risk: "write", ownerOnly: true }, authority);
    if (!decision.allowed) return;

    if (tool === "collab_bot_create") {
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) return { out: JSON.stringify({ error: "请提供要创建的协作助理名称。" }), step: "创建协作助理" };
      if (runtime.listBots().bots.some((b) => b.name === name)) {
        return { out: JSON.stringify({ error: `已有同名协作助理「${name}」，未重复创建。` }), step: "创建协作助理" };
      }
      const created = runtime.createBot({
        name,
        repoPath: UNBOUND_BOT_REPO,
        roleKind: "specialist",
        advisorEnabled: false,
        allowedTools: [],
        ...(typeof args.specialty === "string" && args.specialty.trim() ? { specialty: args.specialty.trim() } : {}),
        ...(typeof args.executionMode === "string" ? { executionMode: args.executionMode as BotExecutionMode } : {}),
        ...(typeof args.thinkingEffort === "string" ? { thinkingEffort: args.thinkingEffort as BotThinkingEffort } : {}),
        ...(typeof args.providerId === "string" && args.providerId.trim() ? { providerId: args.providerId.trim() } : {}),
        ...(typeof args.model === "string" && args.model.trim() ? { model: args.model.trim() } : {}),
      });
      return {
        out: JSON.stringify({ tool, outcome: "verified", text: `已创建协作助理「${created.name}」。`, bot: toPublicCollabBotSummary(created) }),
        step: "创建协作助理",
      };
    }

    if (tool === "collab_bot_update") {
      const targetRef = typeof args.name === "string" ? args.name.trim() : "";
      const bot = runtime.listBots().bots.find((b) => b.name === targetRef || b.projectId === targetRef);
      if (!bot) return { out: JSON.stringify({ error: `未找到协作助理「${targetRef}」。` }), step: "调整协作助理" };
      const patch: Record<string, unknown> = {};
      if (typeof args.next === "string" && args.next.trim()) patch.name = args.next.trim();
      for (const k of ["specialty", "executionMode", "thinkingEffort", "providerId", "model", "acpDeviceId", "acpHarness", "acpModel"] as const) {
        if (typeof args[k] === "string" && args[k].trim()) patch[k] = args[k].trim();
      }
      if (typeof args.enabled === "boolean") patch.enabled = args.enabled;
      const profile = runtime.store.collaboration.archives.read(bot.projectId);
      const privatePatch = typeof args.soul === "string" ? { revision: profile.revision, soul: args.soul } : undefined;
      const updated = runtime.updateCollabBot(bot.projectId, patch, privatePatch);
      return {
        out: JSON.stringify({ tool, outcome: "verified", text: `已修改协作助理「${updated.bot.name}」。`, bot: toPublicCollabBotSummary(updated.bot) }),
        step: "调整协作助理",
      };
    }
    return;
  }
}
