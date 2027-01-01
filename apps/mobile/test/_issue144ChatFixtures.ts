/** Offline ports for a compiled ChatView; leave session transitions, row folding and the
 * loading/error/empty decision in the app. The host provides globalThis.__issue144Chat. */
export function createIssue144ChatStubs(): Record<string, string> {
  const components = (...names: string[]) => names.map(name => `export const ${name} = "${name}";`).join("\n");
  const store = `
    function selector(state) { return Object.assign(fn => fn(state), { getState: () => state }); }
    export const useLive = selector({ link: "online", devices: {} });
    export const useSettings = selector({ chatDisplayMode: "expanded", textScale: 1 });
    export const usePending = selector({ byAgent: {} });
  `;
  return {
    "@tanstack/react-query": `
      const client = { removeQueries() {}, setQueryData() {} };
      export const useQueryClient = () => client;
      export const useQuery = ({queryKey}) => ({
        refetch() {}, ...(queryKey[0] === "session.events" ? globalThis.__issue144Chat.query : {}),
      });
    `,
    "../lib/useKeyboardState": `
      import { useSyncExternalStore } from "react";
      const subscribe = () => () => {};
      const snapshot = () => globalThis.__issue144Chat.keyboard;
      export function useKeyboardState() {
        globalThis.__issue144Chat.keyboardReads++;
        return useSyncExternalStore(subscribe, snapshot, snapshot);
      }
    `,
    "../lib/store": store,
    "./store": store,
    "../lib/relay": 'export function call() { throw Error("offline test"); } export function subscribe() { return () => {}; }',
    "../lib/session": "export const shouldAutoRetryMobileColdStartEvents = () => false, computeMobileEventsRetryDelayMs = () => 0;",
    "../lib/attach": "export const splitPictures = () => [];",
    "../lib/outbox": `
      export const useCapturedCommands = fn => fn({ byAgent: {} }), useUploadProgress = () => null;
      export const followSends = () => ({ shown: [], echoes: new Map(), patches: [], drop: [] });
      export function forget() {} export function forgetAllForAgent() {}
    `,
    "../lib/chatQueue": `
      export const useMobileQueue = fn => fn({ byAgent: {} }), isMobileAgentEffectivelyWorking = () => false;
      export function clearMobileQueueForAgent() {} export function recordMobileSessionEvents() {}
    `,
    "../lib/applog": "export function applog() {}",
    "../lib/subnav": "export function openSub() {} export const SUB_STATUS = {};",
    "./mobileRemoteLinkSurfaces": "export const useMobileRemoteLinks = () => ({ openRemote() {}, remotePanel: null });",
    "./auth": 'export function loadToken() { throw Error("offline test"); }',
    "./assistant": 'export function assistantRequest() { throw Error("offline test"); } export function buildMobileAssistantSourceDeviceHint() {} export const useAssistant = {};',
    "./assistantConfig": "export const useAssistantConfig = {};",
    "./mobileBotCollaborationClient": components("createMobileBotRoomMessageRequestId", "isMobileBotRoomStopped", "isStaleMobileRoomMetadata", "normalizeBotRoom", "startMobileBotRoomMessageSync", "useMobileBotCollaboration"),
    "../theme/theme": "export const usePalette = () => ({});",
    "../theme/pocketMotion": "export const useReducedMotionFlag = () => true; export function triggerCommitHaptic() {}",
    "react-native-reanimated": "export const Easing = { bezier: () => x => x };",
    "react-native": components("Image", "Pressable", "ScrollView", "Text", "View") + `
      export const Platform = { OS: "ios" }, StyleSheet = { create: s => s, hairlineWidth: 1 };
      export const AppState = { currentState: "active" }, AccessibilityInfo = {}, Linking = {};
    `,
    "react-native-paper": components("Text"),
    "@shopify/flash-list": components("FlashList"),
    "@expo/vector-icons": components("MaterialCommunityIcons"),
    "expo-clipboard": "export function setStringAsync() {}",
    "expo-haptics": "export function selectionAsync() {}",
    "./ui": components("EmptyState", "PocketToast"),
    "./pocket": components("PocketSpinner", "PocketButton"),
    "./md": components("Md") + 'import { createContext } from "react"; export const MdImageContext = createContext(null);',
    "./MarkdownWebLinks": 'import { createContext } from "react"; export const MarkdownWebContext = createContext(null);',
    "./MobileChatSearch": 'import { createContext } from "react"; export const MobileSearchContext = createContext(null);' + "export const useMobileChatSearch = () => ({ cancel() {} }), useMobileSearchText = () => '';",
    "./outbox": components("SendMark"),
    "./MobileChatRecoveryElements": components("MobileDateDivider", "MobileFailedReplyCard", "MobileSwitchModelRetrySheet"),
    "./MobileMuseElements": components("CalmWaitingBubble"),
    "./MobileComposerAttachments": components("MobilePendingFileChips"),
    "./MobileChatAttachmentBubbles": components("MobileSentFileChips", "MobileSentImageGrid", "MobileSentMediaCards", "resolveMobilePhotoGridLayout"),
    "./MobileTurnDiffBadge": components("MobileTurnDiffBadge") + "export const computeMobileTurnDiffByAnchorRow = () => new Map();",
    "./icons": components("CuteIcon"),
    ...Object.fromEntries(["PeerMessageRow", "MobileSystemDeliverableView", "MobileChatPlaceholderState",
      "MobileLightboxModal", "MobileTextSelectModal", "DocumentImage", "MobileCommandCard", "ModelBrandIcon"]
      .map(name => ["./" + name, components(name)])),
  };
}
