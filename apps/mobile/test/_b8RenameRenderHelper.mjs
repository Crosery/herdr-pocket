/**
 * ESM virtual-module hooks for `p0-mobile-rename-partner-connections.test.ts`.
 * Wraps `registerMobileTeaHermesHooks()` and adds React Native / Expo stubs
 * needed to render `PluginsScreen` and `SettingsScreen` cleanly under Node ESM.
 */
import { registerHooks } from "node:module";
import { registerMobileTeaHermesHooks } from "./_teaHermesRenderHelper.mjs";

let b8HooksRegistered = false;

export function registerMobileB8RenameHooks() {
  registerMobileTeaHermesHooks();
  if (b8HooksRegistered) return;
  b8HooksRegistered = true;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react-native-qrcode-svg") {
        return { url: "virtual-b8-mobile:qrcode", shortCircuit: true };
      }
      if (specifier === "react-native-reanimated") {
        return { url: "virtual-b8-mobile:reanimated", shortCircuit: true };
      }
      if (specifier === "expo-router") {
        return { url: "virtual-b8-mobile:expo-router", shortCircuit: true };
      }
      if (specifier.endsWith("/lib/alerts") || specifier === "../../lib/alerts") {
        return { url: "virtual-b8-mobile:alerts", shortCircuit: true };
      }
      if (context.parentURL?.startsWith("virtual-b8-mobile:")) {
        return nextResolve(specifier, { ...context, parentURL: import.meta.url });
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "virtual-tea-hermes:react-native") {
        const base = nextLoad(url, context);
        const src =
          typeof base.source === "string"
            ? base.source
            : Buffer.from(base.source).toString("utf8");
        return {
          ...base,
          source: `${src}\nexport const PermissionsAndroid = { PERMISSIONS: { POST_NOTIFICATIONS: "android.permission.POST_NOTIFICATIONS", RECORD_AUDIO: "android.permission.RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, check: async () => true, request: async () => "granted" };\n`,
        };
      }
      if (url === "virtual-b8-mobile:alerts") {
        return {
          format: "module",
          source: `
            export const alertsSupported = false;
            export const alertsInBackground = false;
            export const useAlerts = (sel) => {
              const st = { connected: false, notificationsAllowed: true, batteryUnrestricted: false };
              return typeof sel === "function" ? sel(st) : st;
            };
            export function refreshAlertState() {}
            export async function askNotificationPermission() { return true; }
            export function useAlertSync() {}
          `,
          shortCircuit: true,
        };
      }
      if (url === "virtual-b8-mobile:expo-router") {
        return {
          format: "module",
          source: `
            import React from "react";
            export const router = { push: () => {}, replace: () => {}, back: () => {}, canGoBack: () => false };
            export const Stack = { Screen: () => null };
            export function Link(props) { return React.createElement("a", props, props?.children); }
            export function useLocalSearchParams() { return {}; }
            export function useIsFocused() { return true; }
            export function useFocusEffect() {}
            export function useNavigation() { return { setOptions: () => {}, addListener: () => () => {} }; }
            export function usePreventRemove() {}
            export function useRouter() { return router; }
            export function useSegments() { return []; }
            export function usePathname() { return "/"; }
          `,
          shortCircuit: true,
        };
      }
      if (url === "virtual-b8-mobile:qrcode") {
        return {
          format: "module",
          source: `import React from "react"; export default function QRCode(props) { return React.createElement("div", { "data-qr": props?.value || "" }); }`,
          shortCircuit: true,
        };
      }
      if (url === "virtual-b8-mobile:reanimated") {
        return {
          format: "module",
          source: `
            import React from "react";
            const View = (props) => React.createElement("div", props, props?.children);
            export const Easing = { bezier: () => (t) => t, inOut: (f) => f, out: (f) => f, cubic: (t) => t, quad: (t) => t, linear: (t) => t };
            export const useSharedValue = (v) => ({ value: v });
            export const makeMutable = (v) => ({ value: v });
            export const useDerivedValue = (fn) => ({ value: fn() });
            export const useAnimatedStyle = (fn) => fn();
            export const useFrameCallback = () => ({ setActive: () => {} });
            export const withTiming = (v) => v;
            export const withSpring = (v) => v;
            export const withDelay = (_d, v) => v;
            export const withRepeat = (v) => v;
            export const withSequence = (...a) => a[a.length - 1];
            export const runOnJS = (fn) => fn;
            export const cancelAnimation = () => {};
            export const interpolate = (v) => v;
            export const interpolateColor = (_v, _i, out) => out?.[0] ?? "#000";
            const anim = { duration: () => anim, delay: () => anim, springify: () => anim };
            export const FadeIn = anim;
            export const FadeInDown = anim;
            export const FadeOut = anim;
            export const LinearTransition = anim;
            export default { View, Text: View, createAnimatedComponent: (c) => c };
          `,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });
}
