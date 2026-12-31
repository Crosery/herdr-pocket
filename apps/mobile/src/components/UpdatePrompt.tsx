/**
 * Looks for a new app version in the background and, once per version, asks gently.
 * After that the news only stays in Settings.
 */
import { useEffect } from "react";
import { AppState, Platform } from "react-native";
import { Text } from "react-native-paper";
import { mobileRouter as router } from "../lib/routerReadiness";
import { isPrereleaseVersion } from "@herdr-pocket/protocol";
import { checkForUpdate, currentVersion, downloadUpdate, useNewRelease, useUpdate } from "../lib/update";
import { activeMobileUpdateChannel, shouldShowMobileAutoPrompt } from "../lib/updateChannel";
import { useSettings } from "../lib/store";
import { Mascot } from "./Mascot";
import { PocketDialog } from "./pocket";
import { usePalette } from "../theme/theme";

export function UpdatePrompt() {
  const p = usePalette();
  const release = useNewRelease();
  const phase = useUpdate((s) => s.phase);
  const prompted = useSettings((s) => s.updatePrompted);
  const updateChannel = useSettings((s) => s.updateChannel);
  const updateAutoPrompt = useSettings((s) => s.updateAutoPrompt);

  useEffect(() => {
    if (!updateAutoPrompt) return;
    void checkForUpdate();
    const sub = AppState.addEventListener("change", (st) => st === "active" && void checkForUpdate());
    return () => sub.remove();
  }, [updateAutoPrompt]);

  const current = currentVersion();
  const activeChannel = activeMobileUpdateChannel(updateChannel, current);
  const visible = shouldShowMobileAutoPrompt({
    release,
    phase,
    promptedVersion: prompted,
    channel: activeChannel,
    currentVersion: current,
    autoPromptEnabled: updateAutoPrompt,
  });
  const isBeta = Boolean(release && (release.prerelease || isPrereleaseVersion(release.version)));
  const close = () => release && useSettings.getState().set({ updatePrompted: release.version });

  return (
    <PocketDialog
      visible={visible}
      onDismiss={close}
      hero={<Mascot mood="hello" size={72} />}
      title={isBeta ? "有新测试版（Beta）" : "有新版本啦"}
      body={`Atmamis v${release?.version ?? ""} 已经发布，你现在用的是 v${current}。`}
      actions={[
        { label: "以后再说", onPress: close, tone: "ghost" },
        {
          label: Platform.OS === "ios" ? "打开 TestFlight" : "现在更新",
          onPress: () => {
            close();
            if (Platform.OS !== "ios") router.navigate("/settings");
            void downloadUpdate();
          },
        },
      ]}
    >
      {release?.notes ? (
        <Text numberOfLines={4} style={{ color: p.faint, fontSize: 13, lineHeight: 19, textAlign: "center" }}>
          {release.notes}
        </Text>
      ) : null}
    </PocketDialog>
  );
}
