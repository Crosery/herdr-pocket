import { useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MobileTeaHouseView } from "../components/MobileTeaHouseView";
import { EmptyState, PageBackground, PocketToast } from "../components/ui";
import { useAssistant } from "../lib/assistant";
import { horizontalPad } from "../lib/layoutMetrics";
import { space } from "../theme/tokens";

/** Opened from More or an accepted invite. The stack supplies a one-tap return. */
export default function PartnersScreen() {
  const enabled = useAssistant((s) => s.teaHouseEnabled);
  const insets = useSafeAreaInsets();
  const [toast, setToast] = useState<string | null>(null);
  return (
    <PageBackground>
      {enabled ? (
        <MobileTeaHouseView
          padLeft={horizontalPad(space.lg, insets.left)}
          padRight={horizontalPad(space.lg, insets.right)}
          bottomPad={space.lg + insets.bottom}
          onToast={setToast}
        />
      ) : (
        <EmptyState mood="sleepy" title="伙伴未开启" body="可在设置的实验选项中开启伙伴。" />
      )}
      <PocketToast visible={!!toast} message={toast} onDismiss={() => setToast(null)} />
    </PageBackground>
  );
}
