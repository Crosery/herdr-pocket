import { ASSISTANT_FIVE_LAYER_LIMITS, buildAutoFailoverCandidates, type AssistantItem } from "@herdr-pocket/protocol";
import type { AssistantHost } from "./assistant.ts";
import { AcpDeviceRouter } from "./acpDeviceRouter.ts";
import type { ProjectBotRuntime } from "./projectBotRuntime.ts";
import type { CollaborationServices } from "./botCollaborationBridge.ts";
import type { CollabBotModels } from "./collabBotModelResolver.ts";
import { projectChatRequest, runProjectChat } from "./projectChat.ts";
import { collabBotOperation } from "./collabBotToolCatalog.ts";

type Owner = { runtime: ProjectBotRuntime; host: NonNullable<CollaborationServices["host"]>; items: () => readonly AssistantItem[] };
type CollabModelHost = Owner["host"] & Pick<AssistantHost, "acpHarnesses" | "resolveAcpHarnesses">;

export type CollabTargets = Pick<CollabBotModels, "target" | "providerLabels">;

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

/** Owned by one Assistant; closing it revokes access to pending owner messages. */
export class CollabBotCrudScope {
  private owner?: Owner;
  bind(owner: Owner) { this.owner = owner; }
  close() { this.owner = undefined; }

  /** Model arguments can only narrow a live, paired owner's request. They can neither
   * synthesize a request nor supply its authority, text, revision, or confirmation. */
  async execute(tool: string, args: Record<string, unknown>, askFirst: boolean) {
    const owner = this.owner;
    if (!owner) return;
    const { runtime, host, items } = owner;
    const request = projectChatRequest(runtime, items());
    if (!request || collabBotOperation(request.request)?.name !== tool) return;
    const command = request.request;
    if ("name" in command && args.name !== command.name) return;
    const current = () => this.owner === owner && items().filter(i => i.role === "user").at(-1) === request.item;
    const receipt = await runProjectChat({ runtime, host, current, reviewRequired: () => askFirst }, request);
    return { out: JSON.stringify(receipt), step: receipt.operation?.runningTitle ?? "管理协作助理" };
  }
}
