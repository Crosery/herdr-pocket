import { useCallback } from "react";
import { setConfig, useClientConfig } from "../../lib/config";
import { settingsStore, updateSettings } from "../../lib/store";
import { PocketSwitch, useToast } from "../../components/PocketUI";
import { SetRow } from "./rows";

/**
 * Graduated visual & workspace ergonomics controls surfaced in the formal Look pane.
 * Bound directly to the shared `experimental.*` client config keys and `settingsStore`
 * so legacy disclosure toggles and formal settings always share a single source of truth.
 */
export function LookGraduatedControls() {
  const toast = useToast();
  const cfg = useClientConfig();
  const chatTurnRail = cfg.experimental?.chatTurnRail !== false;
  const spaceGroups = cfg.experimental?.spaceGroups !== false;
  const closeIdleWithoutConfirm = settingsStore.use((s) => Boolean(s.closeIdleAgentWithoutConfirm));

  const toggleConfigFlag = useCallback(
    async (key: "experimental.chatTurnRail" | "experimental.spaceGroups", checked: boolean, label: string) => {
      try {
        await setConfig(key, checked);
        toast(checked ? `已开启${label}` : `已关闭${label}`);
      } catch (err) {
        toast((err as Error).message || "更新开关失败", true);
      }
    },
    [toast],
  );

  const toggleIdleClose = useCallback(
    (checked: boolean) => {
      updateSettings({ closeIdleAgentWithoutConfirm: checked });
      toast(checked ? "已开启空闲或已完成会话免确认关闭" : "已关闭空闲或已完成会话免确认关闭");
    },
    [toast],
  );

  return (
    <div data-testid="look-graduated-controls">
      <SetRow
        title="悬浮轮次刻度导航"
        about="对话右侧显示轮次刻度，悬停预览、点击直达"
      >
        <PocketSwitch
          checked={chatTurnRail}
          onCheckedChange={(v) => void toggleConfigFlag("experimental.chatTurnRail", v, "悬浮轮次刻度导航")}
          label="悬浮轮次刻度导航"
          data-testid="look-chat-turn-rail-switch"
        />
      </SetRow>

      <SetRow
        title="空间组合"
        about="拖动或右键合并同项目空间，支持改名、堆叠徽章与一键解散"
      >
        <PocketSwitch
          checked={spaceGroups}
          onCheckedChange={(v) => void toggleConfigFlag("experimental.spaceGroups", v, "空间组合")}
          label="空间组合"
          data-testid="look-space-groups-switch"
        />
      </SetRow>

      <SetRow
        title="空闲或已完成会话免确认关闭"
        about="仅在目标电脑支持安全关闭，且会话明确处于空闲或已完成状态、无活跃子代理、无未保存文件时直接关闭；其余情况仍会弹窗确认"
      >
        <PocketSwitch
          checked={closeIdleWithoutConfirm}
          onCheckedChange={toggleIdleClose}
          label="空闲或已完成会话免确认关闭"
          data-testid="look-idle-close-switch"
        />
      </SetRow>
    </div>
  );
}
