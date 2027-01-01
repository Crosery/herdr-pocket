import { randomUUID } from "node:crypto";
import {
  PLUGIN_SETUP_REVIEW_MS, getOfficialAssistantPluginMeta, type AssistantPluginId,
  type PluginSetupApplyRequest, type PluginSetupApplyResult, type PluginSetupDiagnosis, type PluginSetupPlan,
  type PluginSetupPrepareRequest, type PluginSetupStep,
} from "@herdr-pocket/protocol";
import { ConfigError } from "./configContract.ts";
import { LOCAL_SDK_FEATURES } from "./pluginCredentialScope.ts";
import type { PluginChatIntent } from "./pluginChatIntent.ts";
import { CLOUD_MEDIA_PLUGINS } from "./pluginInheritance.ts";
import { CATALOG_PROOF_SUMMARY, observeSetup, setupBinding, type PluginSetupContext } from "./pluginSetupState.ts";
import { stalePluginPlan, type SetupOperation } from "./pluginSetupStore.ts";
import { normalizePlugins } from "./plugins.ts";

const UNSUPPORTED_LIVE_PROBE_REASON = "当前配置不支持安全的模型目录检查，已跳过联网核实";

function stepsFor(ctx: PluginSetupContext, state: PluginSetupDiagnosis, request: PluginSetupPrepareRequest): {
  steps: PluginSetupStep[];
  liveProbeSkippedReason?: string;
} {
  if (state.needsHumanSecret || state.needsLocalRuntime) {
    return {
      steps: [{
        id: randomUUID(), title: state.summary, safeAuto: false, requiresHuman: true,
        kind: state.needsHumanSecret ? "request_secret" : "local_runtime",
      }],
    };
  }
  const { pluginId } = state;
  const meta = getOfficialAssistantPluginMeta(pluginId);
  if (state.readiness !== "ready" || !meta?.isSdkPlugin) return { steps: [] };
  const steps: PluginSetupStep[] = [];
  let liveProbeSkippedReason: string | undefined;
  if (state.canReuseAssistant) {
    steps.push({ id: randomUUID(), kind: "inherit_assistant", title: "复核小羊的默认服务，不复制密钥", safeAuto: true });
  }
  if (request.includeLiveProbe) {
    if (ctx.catalogService.canProbeConfiguredModel(pluginId)) {
      steps.push({
        id: randomUUID(), kind: "live_probe", title: "向已配置的服务查询一次模型目录，不生成内容",
        safeAuto: false, requiresHuman: true, mayIncurCost: true,
      });
    } else {
      liveProbeSkippedReason = UNSUPPORTED_LIVE_PROBE_REASON;
    }
  }
  if (request.goal === "configure_and_enable" && !state.enabled) {
    const paid = CLOUD_MEDIA_PLUGINS.some(id => id === pluginId);
    steps.push({
      id: randomUUID(), kind: "enable_plugin", safeAuto: false, requiresHuman: true,
      title: "仅启用「" + meta.nameZh + "」" + (paid ? "，后续使用可能产生费用" : ""),
      ...(paid ? { mayIncurCost: true } : {}),
    });
  }
  return { steps, ...(liveProbeSkippedReason ? { liveProbeSkippedReason } : {}) };
}

export async function preparePluginSetup(
  ctx: PluginSetupContext, pluginId: string, request: PluginSetupPrepareRequest,
): Promise<PluginSetupPlan> {
  return prepare(ctx, pluginId, request, false);
}

async function prepare(ctx: PluginSetupContext, pluginId: string, request: PluginSetupPrepareRequest, preferAssistant: boolean) {
  const { diagnosis, binding } = await observeSetup(ctx, pluginId, request.deviceId);
  const restore = preferAssistant && !diagnosis.enabled && ctx.config.preferAssistantModel(pluginId, ctx.actor, false);
  const built: { steps: PluginSetupStep[]; liveProbeSkippedReason?: string } = restore
    ? { steps: [{ id: randomUUID(), kind: "inherit_assistant", title: "保留原模型，改回复用小羊服务", safeAuto: true }] }
    : stepsFor(ctx, diagnosis, request);
  const { steps, liveProbeSkippedReason } = built;
  const plan: PluginSetupPlan = {
    planId: randomUUID(), planRev: ctx.store.pluginSetup.revision(), expiresAt: Date.now() + PLUGIN_SETUP_REVIEW_MS,
    steps, diagnosis, canAutoApply: diagnosis.readiness === "ready" && steps.every(step => step.safeAuto),
    ...(liveProbeSkippedReason ? { liveProbeSkippedReason } : {}),
  };
  ctx.store.pluginSetup.remember({ plan, scope: ctx.scope, binding });
  return plan;
}

function validateSelection(steps: PluginSetupStep[], confirmed: string[]) {
  if (confirmed.some(id => !steps.some(step => step.id === id))) {
    throw new ConfigError(400, "bad_request", "只能确认本次计划中列出的步骤");
  }
  for (const step of steps) {
    if ((step.kind === "enable_plugin" || step.kind === "live_probe") && !confirmed.includes(step.id)) {
      throw new ConfigError(403, "forbidden", "请在插件详情明确确认需要执行的步骤");
    }
  }
}

function operation(ctx: PluginSetupContext, pluginId: string, request: PluginSetupApplyRequest, mode: "test" | "apply" | "chat"): SetupOperation {
  const { planId, planRev, requestId, confirmStepIds, deviceId } = request;
  const key = ctx.config.hmacAnchor(JSON.stringify(["plugin-setup/request", ctx.scope, requestId]));
  const signature = ctx.config.hmacAnchor(JSON.stringify([
    "plugin-setup/apply", key, mode, pluginId, planId, planRev, deviceId, [...confirmStepIds].sort(),
  ]));
  return { planId, key, signature };
}

function enableOne(ctx: PluginSetupContext, pluginId: string, afterCommit: (notify: () => void) => void) {
  if (!getOfficialAssistantPluginMeta(pluginId)?.isSdkPlugin) throw stalePluginPlan();
  const saved = ctx.assistant.updateSettings({ plugins: { [pluginId]: true } }, ctx.actor, afterCommit);
  if (normalizePlugins(saved.plugins)[pluginId as AssistantPluginId] !== true) throw stalePluginPlan();
}

/** A direct instruction is not a viewer confirmation. Only the current trusted turn can request
 * one offline change. In particular do not turn a list of model-provided flags into confirmStepIds. */
export async function runDirectSetup(ctx: PluginSetupContext, intent: PluginChatIntent, allowChange: boolean) {
  const { pluginId, goal } = intent;
  const plan = await prepare(ctx, pluginId, { goal }, intent.preferAssistant);
  const { diagnosis, steps, planId, planRev } = plan;
  const linkedCloud = diagnosis.optionalEnhancements.some(dep => dep.mayIncurCost &&
    normalizePlugins(ctx.assistant.settings().plugins)[dep.dependencyId as AssistantPluginId]);
  const step = steps.length === 1 ? steps[0] : undefined;
  const restore = intent.preferAssistant && !diagnosis.canReuseAssistant && step?.kind === "inherit_assistant";
  const local = goal === "configure_and_enable" && step?.kind === "enable_plugin" && !step.mayIncurCost &&
    LOCAL_SDK_FEATURES.has(pluginId) && !linkedCloud && diagnosis.readiness === "ready" &&
    diagnosis.verificationLevel === "local_ready" && !diagnosis.needsHumanSecret && !diagnosis.needsLocalRuntime;
  if (!allowChange || intent.reviewOnly || !step || diagnosis.enabled || !(restore || local)) {
    return { diagnosis, linkedCloud, changed: false };
  }
  const journal = ctx.store.pluginSetup;
  const prepared = journal.get(planId);
  const op = operation(ctx, pluginId, { planId, planRev, requestId: randomUUID(), confirmStepIds: [] }, "chat");
  const result = await journal.once(op, async () => journal.commit(op, afterCommit => {
    ctx.reauthorize();
    if (prepared.scope !== ctx.scope || journal.get(planId) !== prepared || prepared.plan !== plan ||
        planRev !== journal.revision() || prepared.binding !== setupBinding(ctx, pluginId) ||
        ctx.assistant.settings().confirm !== "never") throw stalePluginPlan();
    if (restore) {
      if (!ctx.config.preferAssistantModel(pluginId, ctx.actor, true) ||
          !ctx.config.getPluginConfigView(pluginId).inheritedFromAssistant) throw stalePluginPlan();
    } else {
      enableOne(ctx, pluginId, afterCommit);
    }
    // The transaction records the actual write, not a live verification or an invented probe.
    return {
      pluginId, ok: true, changed: true, enabled: !restore, appliedStepIds: [step.id],
      diagnosis: restore
        ? { ...diagnosis, needsHumanSecret: false, configSource: "assistant", canReuseAssistant: true,
            missingRequired: [], verificationLevel: "unverified", summary: "已切换服务，待复核" }
        : { ...diagnosis, enabled: true },
      summary: restore ? "已切换服务" : "已启用本地插件",
    };
  }));
  const current = await observeSetup(ctx, pluginId);
  if (current.diagnosis.readiness !== "ready" ||
      (restore ? !current.diagnosis.canReuseAssistant || current.diagnosis.enabled :
        !current.diagnosis.enabled || current.diagnosis.verificationLevel !== "local_ready")) throw stalePluginPlan();
  return { diagnosis: current.diagnosis, linkedCloud, changed: result.changed };
}

/** Only run the stored plan. The client cannot supply steps, an endpoint, a config patch or a secret. */
export async function applyPluginSetup(
  ctx: PluginSetupContext, pluginId: string, request: PluginSetupApplyRequest, mode: "test" | "apply" = "apply",
): Promise<PluginSetupApplyResult> {
  ctx.reauthorize();
  const journal = ctx.store.pluginSetup;
  const op = operation(ctx, pluginId, request, mode);
  const result = await journal.once(op, async () => {
    const prepared = journal.get(request.planId);
    const { plan, scope, binding } = prepared;
    const { deviceId } = plan.diagnosis;
    const verify = () => {
      ctx.reauthorize();
      if (scope !== ctx.scope || journal.get(request.planId) !== prepared || plan.diagnosis.pluginId !== pluginId ||
          (request.deviceId !== undefined && request.deviceId !== deviceId) ||
          request.planRev !== plan.planRev || journal.revision() !== plan.planRev ||
          setupBinding(ctx, pluginId, deviceId) !== binding) throw stalePluginPlan();
    };
    verify();
    validateSelection(plan.steps, request.confirmStepIds);
    const { diagnosis } = await observeSetup(ctx, pluginId, deviceId);
    verify();
    const previous = plan.diagnosis;
    if (diagnosis.enabled !== previous.enabled || diagnosis.installed !== previous.installed ||
        diagnosis.readiness !== previous.readiness || diagnosis.canReuseAssistant !== previous.canReuseAssistant ||
        diagnosis.missingRequired.join() !== previous.missingRequired.join()) throw stalePluginPlan();

    const appliedStepIds: string[] = [];
    const inherit = plan.steps.find(step => step.kind === "inherit_assistant");
    const probe = plan.steps.find(step => step.kind === "live_probe");
    const enable = plan.steps.find(step => step.kind === "enable_plugin");
    if (mode === "test" && (!probe || enable)) {
      throw new ConfigError(400, "bad_request", "测试只接受单独的联网检查计划");
    }
    if (inherit) {
      // Inheritance already exists as a live overlay. Never write a resolved model, URL or secret.
      if (!diagnosis.canReuseAssistant) throw stalePluginPlan();
      appliedStepIds.push(inherit.id);
    }
    if (probe) {
      let listed = false;
      try { listed = await ctx.catalogService.probeConfiguredModel(pluginId, verify); } catch { /* No raw upstream errors. */ }
      verify();
      diagnosis.checkedAt = Date.now();
      if (listed) {
        appliedStepIds.push(probe.id);
        diagnosis.verificationLevel = "live_verified";
        diagnosis.evidence = "model_catalog";
        diagnosis.summary = CATALOG_PROOF_SUMMARY;
      } else {
        delete diagnosis.evidence;
        diagnosis.verificationLevel = "unverified";
        diagnosis.readiness = "error";
        diagnosis.summary = "未能联网核实所选模型，未更改开关，请检查服务或权限";
      }
    }
    return journal.commit(op, afterCommit => {
      verify();
      const ok = diagnosis.readiness === "ready";
      let changed = false;
      if (ok && enable) {
        enableOne(ctx, pluginId, afterCommit);
        diagnosis.enabled = true;
        changed = true;
        appliedStepIds.push(enable.id);
      }
      if (probe) {
        const current = setupBinding(ctx, pluginId, deviceId);
        afterCommit(() => journal.recordProbe(current, ok ? diagnosis.checkedAt : undefined));
      }
      return {
        ok, changed, pluginId, appliedStepIds, diagnosis, enabled: diagnosis.enabled,
        summary: (changed ? "已启用当前插件。" : "") + diagnosis.summary,
      };
    });
  });
  ctx.reauthorize();
  return result;
}
