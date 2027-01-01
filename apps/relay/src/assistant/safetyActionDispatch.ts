/**
 * Direct execution & observability helpers for Layer-5 `safety_boundary` approvals
 * and structured tool failure detection.
 *
 * Extracted from `assistant.ts` to preserve the single-file line-count ratchet while
 * closing the approval-card execution loop for owner-managed software actions
 * (`collab_bot_delete`, `app_capabilities_invoke`).
 */
import type { AssistantAction, SafetyBoundaryApprovalCard } from "@herdr-pocket/protocol";
import { APP_CAPABILITIES_INVOKE_TOOL, type AppCapabilityRegistry, type CapabilityCallerContext } from "./capabilities/index.ts";
import type { CollabBotCrudScope } from "./collabBotCrudTools.ts";
import { isPluginToolOutputFailure } from "./pluginExecControl.ts";
import {
  computeBoundaryPayloadHash,
  evaluateSafetyBoundary,
  stripSpoofedApprovalFlags,
  type RuntimeVaultInjector,
  type SafetyApprovalStore,
} from "./safetyBoundary.ts";

const DIRECT_EXECUTABLE_SAFETY_TOOLS: ReadonlySet<string> = new Set([
  "collab_bot_delete",
  APP_CAPABILITIES_INVOKE_TOOL,
]);

/** Returns true for self-contained Relay owner-management tools executed directly upon approval click. */
export function isDirectExecutableSafetyTool(toolName: string | undefined): boolean {
  return typeof toolName === "string" && DIRECT_EXECUTABLE_SAFETY_TOOLS.has(toolName.trim());
}

export interface SafetyActionDispatchDeps {
  readonly safetyApprovals: SafetyApprovalStore;
  readonly vault: RuntimeVaultInjector;
  readonly collabBots?: CollabBotCrudScope;
  readonly capabilities: AppCapabilityRegistry;
}

function parseExecutionOutcome(rawOut: string): { state: AssistantAction["state"]; result: string } {
  const trimmed = rawOut.trim();
  if (!trimmed.startsWith("{")) {
    return { state: "done", result: trimmed || "已完成操作" };
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed.ok === false || (typeof parsed.error === "string" && parsed.error.trim())) {
      const errText =
        (typeof parsed.error === "string" && parsed.error.trim()) ||
        (typeof parsed.summary === "string" && parsed.summary.trim()) ||
        (typeof parsed.text === "string" && parsed.text.trim()) ||
        "执行失败";
      return { state: "failed", result: errText };
    }
    const okText =
      (typeof parsed.summary === "string" && parsed.summary.trim()) ||
      (typeof parsed.text === "string" && parsed.text.trim()) ||
      "已完成操作";
    return { state: "done", result: okText };
  } catch {
    return { state: "done", result: trimmed || "已完成操作" };
  }
}

/**
 * Approves a server `SafetyApprovalStore` record and, for direct Relay owner-management
 * actions (`collab_bot_delete`, `app_capabilities_invoke`), atomically consumes the
 * single-use token and executes the action immediately so the confirmation card reports
 * the real execution result instead of dead-ending at "已批准系统安全审批单".
 */
export async function executeApprovedSafetyAction(
  act: AssistantAction,
  deps: SafetyActionDispatchDeps,
): Promise<{ state: AssistantAction["state"]; result: string }> {
  const sid = act.safetyActionId?.trim();
  if (!sid) {
    throw new Error("缺少系统安全审批单编号，无法批准高风险操作");
  }
  deps.safetyApprovals.approve(sid, act.safetyPayloadHash);

  const toolName = act.toolName?.trim();
  if (!isDirectExecutableSafetyTool(toolName)) {
    return {
      state: "done",
      result: `已批准系统安全审批单（${sid}），可按原参数执行一次`,
    };
  }

  const stored = deps.safetyApprovals.get(sid);
  const baseArgs = (act.args ?? stored?.redactedArgs ?? {}) as Record<string, unknown>;
  const { sanitizedArgs } = stripSpoofedApprovalFlags(baseArgs);
  const payloadHash = computeBoundaryPayloadHash(toolName!, sanitizedArgs);

  // Consume the single-use server approval token atomically so replay is impossible.
  const preCheck = evaluateSafetyBoundary(toolName!, { ...sanitizedArgs, approvedActionId: sid }, {
    askFirst: false,
    approvalStore: deps.safetyApprovals,
    vault: deps.vault,
  });
  if (preCheck.riskClass === "high_risk_write") {
    if (!preCheck.allowed) {
      return { state: "failed", result: preCheck.reason || "系统审批核验失败，未执行" };
    }
  } else {
    // Tools promoted to safety_boundary via `confirm === "always"` (local_safe capabilities):
    // still consume the single-use approval record strictly once against toolName + payloadHash.
    const consumed = deps.safetyApprovals.verifyAndConsumeApproved(sid, toolName!, payloadHash);
    if (!consumed.ok) {
      return { state: "failed", result: consumed.reason };
    }
  }

  const ownerAuthority: CapabilityCallerContext = {
    verifiedOwner: true,
    senderRole: "owner",
    channel: "app",
    chatType: "dm",
    isExternal: false,
    isSyntheticWake: false,
    askFirst: false,
    humanApproved: true,
  };

  if (toolName === "collab_bot_delete") {
    const executed = await deps.collabBots?.execute(toolName, sanitizedArgs, false, ownerAuthority);
    if (!executed) {
      return { state: "failed", result: "未能执行协作助理删除，请检查助理状态后重试。" };
    }
    return parseExecutionOutcome(executed.out);
  }

  if (toolName === APP_CAPABILITIES_INVOKE_TOOL) {
    const executed = await deps.capabilities.executeTool(toolName, sanitizedArgs, ownerAuthority);
    if (!executed) {
      return { state: "failed", result: "未找到对应的软件能力执行器。" };
    }
    return parseExecutionOutcome(executed.out);
  }

  return { state: "failed", result: `不支持直接执行审批工具 ${toolName}` };
}

/** Issues a pending Layer-5 approval card when `confirm === "always"` intercepts a capability write. */
export function buildCapabilityConfirmationCard(
  toolName: string,
  rawInput: Record<string, unknown>,
  approvalStore: SafetyApprovalStore,
  vault: RuntimeVaultInjector,
): SafetyBoundaryApprovalCard {
  const { sanitizedArgs } = stripSpoofedApprovalFlags(rawInput);
  const payloadHash = computeBoundaryPayloadHash(toolName, sanitizedArgs);
  const redactedArgs = vault.redactValue(sanitizedArgs) as Record<string, unknown>;
  const dom = typeof sanitizedArgs.domain === "string" ? sanitizedArgs.domain.trim() : "";
  const act = typeof sanitizedArgs.action === "string" ? sanitizedArgs.action.trim() : "";
  const label = dom && act ? `${dom}.${act}` : toolName;
  const pending = approvalStore.issuePending({
    toolName,
    summary: `高风险写操作审批：${label}`,
    payloadHash,
    redactedArgs,
  });
  return {
    actionId: pending.actionId,
    toolName,
    riskClass: "high_risk_write",
    summary: pending.summary,
    redactedArgs: pending.redactedArgs,
    payloadHash: pending.payloadHash,
    expiresAt: pending.expiresAt,
  };
}

/**
 * Converts a `confirmation_required` capability refusal (`confirm === "always"`) into a
 * real clickable pending `safety_boundary` approval card so approving executes immediately.
 */
export function maybePromoteCapabilityConfirmationToCard(
  capRes: { out: string; step: string },
  toolName: string,
  input: Record<string, unknown>,
  approvalStore: SafetyApprovalStore,
  vault: RuntimeVaultInjector,
  propose: (draft: Omit<AssistantAction, "id" | "state" | "createdAt">, state: "pending") => void,
): { out: string; step: string } {
  if (toolName !== APP_CAPABILITIES_INVOKE_TOOL) return capRes;
  try {
    const parsed = JSON.parse(capRes.out) as Record<string, unknown>;
    if (parsed.ok !== false || parsed.errorCode !== "confirmation_required") return capRes;
    const card = buildCapabilityConfirmationCard(toolName, input, approvalStore, vault);
    propose(
      {
        kind: "safety_boundary",
        summary: card.summary,
        toolName: card.toolName,
        safetyActionId: card.actionId,
        safetyPayloadHash: card.payloadHash,
        args: card.redactedArgs,
      },
      "pending",
    );
    return {
      out: JSON.stringify({
        blockedBySafetyBoundary: true,
        reason: typeof parsed.error === "string" ? parsed.error : "当前已开启「动手前先问」，请先在审批卡点击确认执行。",
        approvalCard: card,
      }),
      step: `等待操作审批（${card.summary}）`,
    };
  } catch {
    return capRes;
  }
}

const SAFE_TELEMETRY_ERROR_RE = /^[a-z][a-z0-9_.-]{0,47}$/;

/** Returns true when a tool returned a structured JSON failure (`ok: false` or non-empty `error`) without throwing. */
export function isStructuredToolFailure(out: string): boolean {
  if (isPluginToolOutputFailure(out)) return true;
  const trimmed = out.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed.blockedBySafetyBoundary === true) return false;
    return typeof parsed.error === "string" && parsed.error.trim().length > 0;
  } catch {
    return false;
  }
}

/** Extracts a content-free allowlist-safe error code from structured JSON tool output for telemetry. */
export function extractStructuredToolErrorCode(out: string, fallback = "tool_failed"): string {
  const sanitize = (raw: unknown): string | undefined => {
    if (typeof raw !== "string") return undefined;
    const clean = raw.trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, "_").replace(/^[^a-z]+/, "").slice(0, 48);
    return SAFE_TELEMETRY_ERROR_RE.test(clean) ? clean : undefined;
  };
  const trimmed = out.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const fromField = sanitize(parsed.errorCode) ?? sanitize(parsed.code);
      if (fromField) return fromField;
    } catch {
      // ignore non-JSON
    }
  }
  return sanitize(fallback) ?? "tool_failed";
}
