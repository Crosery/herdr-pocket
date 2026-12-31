import { Sparkles } from "lucide-react";
import {
  openPhone,
  openPhoneSettingsPage,
  type AssistantConfigDeepLink,
  type PhoneSettingsSubPage,
} from "../lib/phoneNavigation";
import { closeSettingsFrame, setPalette, setWorkbenchMode } from "./shellStore";

export type { AssistantConfigDeepLink, PhoneSettingsSubPage };

/** Command palette shortcut metadata routing assistant queries straight into Companion Phone OS. */
export const PHONE_ASSISTANT_SETTINGS_COMMAND = {
  id: "phone-assistant-settings",
  group: "设置" as const,
  label: "小羊手机：助理设置",
  icon: Sparkles,
  terms: "小羊助理 模型 服务商 回复方式 名字 语音 提示词 assistant model provider voice",
  run: () => openAssistantPhoneSettings(),
};

/**
 * Single-source-of-truth desktop route for all assistant setting shortcuts.
 * Retires the legacy SettingsFrame "assistant" pane and opens the Companion Phone OS
 * ("设置" or "记忆" tab) inside Pure Assistant Mode directly at the requested subpage.
 */
export function openAssistantPhoneSettings(target?: AssistantConfigDeepLink | null): void {
  closeSettingsFrame();
  setPalette(false);
  setWorkbenchMode("assistant");
  if (target === "memories") {
    openPhone("memo", "main");
    return;
  }
  const subPage: PhoneSettingsSubPage | null =
    target === "prompts"
      ? "voice"
      : target === "reply" || target === "models" || target === "voice" || target === "guide"
        ? target
        : null;
  openPhoneSettingsPage(subPage, "main");
}
