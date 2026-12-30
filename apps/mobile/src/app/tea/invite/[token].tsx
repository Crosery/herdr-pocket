/**
 * Deep link route: `herdrpocket://tea/invite/<token>#k=<secret>` (and `herdr://tea/invite/<token>#k=<secret>`).
 * Catches incoming OS Tea House invite links cleanly so Expo Router never falls back to Unmatched 404,
 * reconstructs the full URL preserving `#k=`, hands it to `useTeaHouse.getState().receiveIncomingInviteUrl`,
 * and redirects straight into the Assistant / Tea House tab.
 */
import { useEffect, useRef } from "react";
import { View } from "react-native";
import * as Linking from "expo-linking";
import { useLocalSearchParams } from "expo-router";
import { PageBackground } from "../../../components/ui";
import { PocketSpinner } from "../../../components/pocket";
import { getLastObservedIncomingUrl, useTeaHouse } from "../../../lib/teaHouse";
import { mobileRouter as router, tryImperativeRouterCall, useMobileRouterReady } from "../../../lib/routerReadiness";
import {
  TEA_SCAN_TARGET_ROUTE,
  reconstructMobileTeaInviteUrl,
} from "../../../lib/teaHouseHelpers";

export async function dispatchTeaInviteDeepLinkRoute(input: {
  token?: string | string[] | null;
  k?: string | string[] | null;
  relay?: string | string[] | null;
  liveUrl?: string | null;
  replace?: (href: typeof TEA_SCAN_TARGET_ROUTE) => boolean;
}): Promise<{ fullUrl: string | null; outcome: "buffered" | "prompt_enable" | "queued" | "ignored" }> {
  let initialUrl: string | null = null;
  try {
    initialUrl = await Linking.getInitialURL();
  } catch {
    initialUrl = null;
  }
  const fullUrl = reconstructMobileTeaInviteUrl({
    token: input.token,
    k: input.k,
    relay: input.relay,
    rawUrl: input.liveUrl,
    candidateUrls: [getLastObservedIncomingUrl(), initialUrl],
  });
  const outcome = fullUrl
    ? useTeaHouse.getState().receiveIncomingInviteUrl(fullUrl)
    : "ignored";
  if (input.replace) {
    input.replace(TEA_SCAN_TARGET_ROUTE);
  } else {
    tryImperativeRouterCall(() => router.replace(TEA_SCAN_TARGET_ROUTE));
  }
  return { fullUrl, outcome };
}

export default function TeaInviteDeepLinkScreen() {
  const params = useLocalSearchParams<{
    token?: string | string[];
    k?: string | string[];
    relay?: string | string[];
  }>();
  const liveUrl = typeof Linking.useURL === "function" ? Linking.useURL() : null;
  const { ready: routerReady, safeReplace } = useMobileRouterReady();
  const dispatchedRef = useRef(false);

  useEffect(() => {
    if (!routerReady || dispatchedRef.current) return;
    dispatchedRef.current = true;
    void dispatchTeaInviteDeepLinkRoute({
      token: params.token,
      k: params.k,
      relay: params.relay,
      liveUrl,
      replace: (href) => safeReplace(href),
    });
  }, [params.token, params.k, params.relay, liveUrl, routerReady, safeReplace]);

  return (
    <PageBackground>
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        <PocketSpinner size={24} />
      </View>
    </PageBackground>
  );
}
