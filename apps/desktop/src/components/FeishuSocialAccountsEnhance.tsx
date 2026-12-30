/**
 * Unified Feishu scenario, per-assistant binding, identity sync, pure-LLM reply decision,
 * and Bot-to-Bot thread collaboration panel embedded directly inside the existing
 * 「连接 → 飞书」 view (`AssistantSocialAccountsSpace`) — zero duplicate concept.
 */
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { assistantConfigStore, assistantStore, loadAssistantConfig } from "../lib/assistant";
import { loadProjectBotOverview, projectBotStore } from "../lib/projectBotClient";
import { FeishuBotBindingCard } from "./FeishuBotBindingCard";
import { PocketSelect } from "./PocketUI";

const MAIN_TARGET_VALUE = "main";

export const FeishuSocialAccountsEnhance = memo(function FeishuSocialAccountsEnhance() {
  const cfg = assistantConfigStore.use((s) => s.config);
  const customName = assistantStore.use((s) => s.settings.customName);
  const overview = projectBotStore.use((s) => s.overview);
  const [selectedTarget, setSelectedTarget] = useState<string>(MAIN_TARGET_VALUE);

  useEffect(() => {
    if (!overview) void loadProjectBotOverview().catch(() => undefined);
  }, [overview]);

  const bots = useMemo(() => overview?.projects.map((p) => p.bot) ?? [], [overview]);
  const mainName = (typeof customName === "string" && customName.trim()) || cfg?.name?.trim() || "小羊";

  const targetOptions = useMemo(
    () => [
      { value: MAIN_TARGET_VALUE, label: `${mainName}（主助理）` },
      ...bots.map((b) => ({
        value: `project:${b.projectId}`,
        label: b.specialty ? `${b.name} · ${b.specialty.slice(0, 14)}` : `${b.name}（协作伙伴）`,
      })),
    ],
    [bots, mainName],
  );

  const activeBot = useMemo(() => {
    if (!selectedTarget.startsWith("project:")) return null;
    const id = selectedTarget.slice("project:".length);
    return bots.find((b) => b.projectId === id) ?? null;
  }, [bots, selectedTarget]);

  const handleBindingChange = useCallback(() => { void loadAssistantConfig(); }, []);

  return (
    <div className="stack" style={{ gap: 8 }} data-testid="social-feishu-scenario-enhance">
      <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <span className="v3-social-section-label">按助理绑定与群聊策略</span>
        {bots.length > 0 ? (
          <div style={{ minWidth: 180 }}>
            <PocketSelect
              size="sm"
              ariaLabel="选择接入飞书的助理"
              value={activeBot ? selectedTarget : MAIN_TARGET_VALUE}
              options={targetOptions}
              onValueChange={setSelectedTarget}
            />
          </div>
        ) : null}
      </div>
      <FeishuBotBindingCard
        key={activeBot ? `project:${activeBot.projectId}` : MAIN_TARGET_VALUE}
        targetKind={activeBot ? "project" : "main"}
        botId={activeBot?.projectId}
        assistantName={activeBot ? activeBot.name : mainName}
        assistantDesc={activeBot ? (activeBot.specialty || "协作伙伴") : "日常规划、跨机调度与提醒"}
        compact
        onBindingChange={handleBindingChange}
      />
    </div>
  );
});
