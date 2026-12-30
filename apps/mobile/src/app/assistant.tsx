import { Redirect } from "expo-router";
import { cancelPendingMobileMemoGraphReturn } from "../lib/mobileMemoGraphReturn";

/** herdrpocket://assistant (tapping an alert) lands on the assistant tab without re-opening prior memo sheets. */
export default function AssistantLink() {
  cancelPendingMobileMemoGraphReturn();
  return <Redirect href="/" />;
}
