import { ExperimentalSettingsScreen } from "../../components/experimental/ExperimentalSettingsScreen";
import { mobileRouter as router } from "../../lib/routerReadiness";
export { classifyMobileServerMode } from "../../lib/mobileUiHelpers";

export default function SettingsScreen() {
  return <ExperimentalSettingsScreen onBack={() => router.canGoBack() ? router.back() : router.navigate("/(tabs)")} />;
}
