import { memo, useCallback, useState } from "react";
import { mobileRouter as router } from "../lib/routerReadiness";
import { PocketDialog } from "./pocket";
import { showAppToast } from "../lib/store";
import { useTeaHouse } from "../lib/teaHouse";
import { TEA_SCAN_TARGET_ROUTE } from "../lib/teaHouseHelpers";

/**
 * Lightweight root-level enablement prompt mounted in `_layout.tsx`.
 * When a user receives a Tea House invite deep link while `teaHouseEnabled === false`
 * (on ANY tab), this dialog lets them enable Tea House, initialize identity, preview
 * the invite, and jump straight into the Tea House confirmation card in 1 click.
 */
export const MobileTeaInviteEnableGate = memo(function MobileTeaInviteEnableGate() {
  const inviteEnablePromptUrl = useTeaHouse((s) => s.inviteEnablePromptUrl);
  const [busy, setBusy] = useState(false);

  const handleDismiss = useCallback(() => {
    if (busy) return;
    useTeaHouse.getState().dismissInviteEnablePrompt();
  }, [busy]);

  const handleEnableAndPreview = useCallback(async () => {
    if (busy || !inviteEnablePromptUrl) return;
    setBusy(true);
    try {
      await useTeaHouse.getState().enableTeaHouseAndPreviewInvite(inviteEnablePromptUrl);
      useTeaHouse.getState().consumePendingOpenTeaHouseTab();
      router.replace(TEA_SCAN_TARGET_ROUTE);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "开启伙伴或查看邀请失败";
      showAppToast(msg, { tone: "error" });
    } finally {
      setBusy(false);
    }
  }, [busy, inviteEnablePromptUrl]);

  return (
    <PocketDialog
      visible={Boolean(inviteEnablePromptUrl)}
      onDismiss={handleDismiss}
      title="收到伙伴邀请"
      body="收到伙伴好友邀请，是否开启伙伴并查看？开启后将自动加载对方名片供你确认添加。"
      actions={[
        {
          label: "暂不开启",
          tone: "ghost",
          onPress: handleDismiss,
        },
        {
          label: "开启并查看",
          tone: "primary",
          loading: busy,
          onPress: () => void handleEnableAndPreview(),
        },
      ]}
    />
  );
});
