/**
 * Active mobile Feishu assistant target switcher (`主助理` + all `协作助理`).
 *
 * Mounted inside the default-enabled 「设置 → 扩展市场 → 连接 → 飞书 / Lark」 sheet
 * (`/assistant-config/plugins?tab=social`) so users can bind and manage independent Feishu Bots
 * for both the main assistant and every collaboration assistant without enabling experimental UI.
 */
import { memo, useEffect, useMemo } from "react";
import { ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import type { ProjectBotOverviewEntry, ProjectBotRecord } from "@herdr-pocket/protocol";
import { loadMobileProjectBotOverview, useMobileProjectBots } from "../lib/mobileProjectBotClient";
import { useSettings } from "../lib/store";
import { fonts, space, type Palette } from "../theme/tokens";
import { PocketChip } from "./pocket";

export const MOBILE_FEISHU_MAIN_TARGET = "main";

export interface MobileFeishuTargetOption {
  value: string;
  targetKind: "main" | "project";
  botId?: string;
  label: string;
  sub?: string;
  bot: ProjectBotRecord | null;
}

/** Pure selector building the Feishu binding target list from real main custom name + project bots. */
export function resolveMobileFeishuTargetList(
  mainCustomName: string | undefined | null,
  overview: { projects?: ReadonlyArray<Pick<ProjectBotOverviewEntry, "bot">> } | null | undefined,
): { mainName: string; options: MobileFeishuTargetOption[] } {
  const mainName = typeof mainCustomName === "string" ? mainCustomName.trim() : "";
  const bots = Array.isArray(overview?.projects) ? overview.projects.map((entry) => entry.bot) : [];
  const options: MobileFeishuTargetOption[] = [
    {
      value: MOBILE_FEISHU_MAIN_TARGET,
      targetKind: "main",
      label: mainName ? `${mainName}（主助理）` : "主助理",
      sub: "日常规划、跨机调度与提醒",
      bot: null,
    },
    ...bots.map((bot) => ({
      value: `project:${bot.projectId}`,
      targetKind: "project" as const,
      botId: bot.projectId,
      label: bot.name,
      sub: bot.specialty || bot.soulSummary || "协作助理",
      bot,
    })),
  ];
  return { mainName, options };
}

export interface MobileFeishuTargetBarProps {
  palette: Palette;
  selectedTarget: string;
  onSelectTarget: (target: string) => void;
  onMainNameChange?: (name: string) => void;
  onActiveBotChange?: (bot: ProjectBotRecord | null) => void;
}

export const MobileFeishuTargetBar = memo(function MobileFeishuTargetBar({
  palette: p,
  selectedTarget,
  onSelectTarget,
  onMainNameChange,
  onActiveBotChange,
}: MobileFeishuTargetBarProps) {
  const assistantCustomName = useSettings((s) => s.assistantCustomName);
  const overview = useMobileProjectBots((s) => s.overview);

  useEffect(() => {
    if (!overview) void loadMobileProjectBotOverview().catch(() => undefined);
  }, [overview]);

  const { mainName, options } = useMemo(
    () => resolveMobileFeishuTargetList(assistantCustomName, overview),
    [assistantCustomName, overview],
  );

  const selectedOption = useMemo(
    () => options.find((o) => o.value === selectedTarget) ?? options[0]!,
    [options, selectedTarget],
  );

  useEffect(() => {
    onMainNameChange?.(mainName);
  }, [mainName, onMainNameChange]);

  useEffect(() => {
    onActiveBotChange?.(selectedOption.bot);
  }, [onActiveBotChange, selectedOption.bot]);

  if (options.length <= 1) return null;

  return (
    <View testID="mobile-feishu-target-bar" style={{ gap: space.xs }}>
      <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>
        选择要接入飞书的助理（支持主助理与全部协作助理）
      </Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ gap: space.xs, paddingVertical: 2 }}
      >
        {options.map((opt) => (
          <PocketChip
            key={opt.value}
            label={opt.label}
            on={selectedOption.value === opt.value}
            onPress={() => onSelectTarget(opt.value)}
          />
        ))}
      </ScrollView>
    </View>
  );
});
