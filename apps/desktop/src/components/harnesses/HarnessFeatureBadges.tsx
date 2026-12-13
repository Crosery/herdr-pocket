import { memo } from "react";
import { Infinity as InfinityIcon } from "lucide-react";
import { ModelBrandIcon } from "../ModelBrandIcon";
import { SwarmHexIcon } from "./SwarmHiveVisuals";

export interface HarnessAdapterDescriptor {
  id: "agy" | "codex" | "claude-code" | "dsh" | "omp";
  title: string;
  brand: string;
  summary: string;
  configKey?: "experimental.swarmHiveView" | "experimental.dshTuiAdapter";
  highlights: readonly string[];
}

/**
 * Modular registry of per-Harness signature UI adaptations in Herdr Pocket.
 * Each major coding-agent harness gets bespoke visual ergonomics reflecting its
 * native strengths instead of a lowest-common-denominator generic wrapper.
 */
export const HARNESS_SIGNATURE_ADAPTERS: ReadonlyArray<HarnessAdapterDescriptor> = [
  {
    id: "agy",
    title: "Antigravity 工蜂群（Swarm Hive）列表原生树",
    brand: "google",
    summary: "识别 Antigravity /swarm 编排拓扑，在侧栏 Agent 列表内直接展开蜂巢树与工蜂状态灯，告别喧宾夺主的顶部横幅。",
    configKey: "experimental.swarmHiveView",
    highlights: ["侧栏列表内嵌展开蜂群树", "工蜂运行 / 等待 / 完成状态灯", "独立 @roster 路由"],
  },
  {
    id: "codex",
    title: "Codex 推理滑条与 ∞ 持续模式专属适配",
    brand: "openai",
    summary: "还原 ChatGPT 风格分段思考滑动条与深紫星空 ∞ 持续模式，搭配多分辨率压缩模型胶囊与 Plan / Patch 变更脉络。",
    highlights: ["分段思考滑动条", "∞ 持续星空粒子模式", "账号切换即时刷新额度"],
  },
  {
    id: "claude-code",
    title: "Claude Code 子 Agent 谱系与权限计划适配",
    brand: "anthropic",
    summary: "针对 Claude Code 专属强化 Subagent 调用链折叠、思考预算与 Plan / 授权确认条自适应折行，窄分屏零截断。",
    highlights: ["Subagent 谱系折叠", "授权确认条自适应折行", "OAuth 5h / 周双窗额度"],
  },
  {
    id: "dsh",
    title: "DeepSeek Harness（dsh-tui / dst）推理链与刻度导航",
    brand: "deepseek",
    summary: "专属识别 dsh / dsh-tui / dst 会话形态、深度推理链与右侧独立槽位悬浮轮次刻度导航。",
    configKey: "experimental.dshTuiAdapter",
    highlights: ["独立槽位轮次刻度", "悬停预览直达单轮", "零正文遮挡"],
  },
  {
    id: "omp",
    title: "OMP / Pi 多模型角色路由与 API 计费隔离",
    brand: "omp",
    summary: "内置 @smol / @slow / @plan / @commit 角色模型快切，自动识别 API Key 计费会话并与 OAuth 订阅额度严格隔离。",
    highlights: ["角色槽位一键切换", "API 花费与 OAuth 隔离", "热力微格就近悬浮卡"],
  },
];

/** Clean, restrained Apple/Linear miniature visual preview for each Harness adapter inside Settings -> 实验性功能. */
export const HarnessAdapterPreview = memo(function HarnessAdapterPreview({
  id,
}: {
  id: HarnessAdapterDescriptor["id"];
}) {
  if (id === "agy") {
    return (
      <div className="exp-adapter-preview is-swarm-tree" data-testid="exp-swarm-tree-preview" aria-hidden="true">
        <div className="exp-tree-head">
          <SwarmHexIcon size={11.5} />
          <span className="exp-tree-count mono">2/3</span>
          <span className="exp-tree-meta">列表原生蜂群树</span>
        </div>
        <div className="exp-tree-rows">
          <div className="exp-tree-row">
            <span className="exp-tree-dot is-live" />
            <span className="mono">@dev-ui</span>
            <span className="exp-tree-role">前端架构</span>
          </div>
          <div className="exp-tree-row">
            <span className="exp-tree-dot is-live" />
            <span className="mono">@qa-verify</span>
            <span className="exp-tree-role">全量质检</span>
          </div>
          <div className="exp-tree-row">
            <span className="exp-tree-dot is-wait" />
            <span className="mono">@monitor</span>
            <span className="exp-tree-role">进度巡检</span>
          </div>
        </div>
      </div>
    );
  }
  if (id === "codex") {
    return (
      <div className="exp-adapter-preview is-codex" data-testid="exp-codex-preview" aria-hidden="true">
        <span className="exp-mini-chip">
          <ModelBrandIcon provider="openai" size={12} />
          <span className="mono">6.3 Astra</span>
        </span>
        <span className="exp-mini-cosmic-pill">
          <span>持续</span>
          <InfinityIcon size={11} />
        </span>
        <span className="exp-mini-track">
          <span className="exp-mini-fill" />
          <span className="exp-mini-thumb" />
        </span>
      </div>
    );
  }
  if (id === "claude-code") {
    return (
      <div className="exp-adapter-preview is-claude" data-testid="exp-claude-preview" aria-hidden="true">
        <span className="exp-mini-chip">
          <ModelBrandIcon provider="anthropic" size={12} />
          <span>Subagent 谱系</span>
        </span>
        <span className="exp-mini-pill">Plan / 授权条</span>
        <span className="exp-mini-pill mono">5h · 周双窗</span>
      </div>
    );
  }
  if (id === "omp") {
    return (
      <div className="exp-adapter-preview is-omp" data-testid="exp-omp-preview" aria-hidden="true">
        <span className="exp-mini-pill mono">@default</span>
        <span className="exp-mini-pill mono">@plan</span>
        <span className="exp-mini-pill mono">@smol</span>
        <span className="exp-mini-pill is-accent mono">API $ 实时计费</span>
      </div>
    );
  }
  return null;
});
