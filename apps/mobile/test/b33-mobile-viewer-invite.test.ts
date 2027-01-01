import assert from "node:assert/strict";
import test from "node:test";
import {
  collectText, createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  findNodes, installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const server = "https://pocket.example.com/team/pocket";
const web = server + "/app/#pair=meow4821";
const code = "MEOW-4821";
const host = createInteractiveReactHost();
const env = { clipboard: web, calls: [] as string[][] };
Object.assign(globalThis, { b33MobileInvite: env, b33InviteHost: host });
installMobileTsxHooks({
  namespace: "b33-mobile-invite",
  stubs: {
    react: createVirtualReactHostSource("b33InviteHost") +
      "export const lazy = fn => fn; export const Suspense = ({ children }) => children;",
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": 'export const View="View", Pressable="Pressable", ScrollView="ScrollView", Platform={OS:"android"}, AppState={addEventListener:()=>({remove(){}})};',
    "react-native-paper": 'export const Text="Text";',
    "@expo/vector-icons": 'export const MaterialCommunityIcons="Icon";',
    "react-native-safe-area-context": "export const useSafeAreaInsets=()=>({top:0,bottom:0});",
    "expo-haptics": "export const notificationAsync=async()=>{}, NotificationFeedbackType={};",
    "expo-clipboard": "export const getStringAsync=async()=>globalThis.b33MobileInvite.clipboard, hasStringAsync=async()=>true;",
    "../components/ui": 'export const PageBackground="Page", Card="Card", PairSuccess="Success";',
    "../components/pocket": 'export const PocketButton="Button", PocketInput="Input";',
    "../components/PocketKeyboardAvoidingView": 'export const PocketKeyboardAvoidingView="Keyboard";',
    "../components/MobileOfficialServerCard": 'export const MobileOfficialServerCard="Account";',
    "../components/MobileOfficialServerEntry": 'export const MobileOfficialServerEntry="Official";',
    "../components/Mascot": 'export const Mascot="Mascot", Sparkle="Sparkle";',
    "../theme/theme": "export const usePalette=()=>({});",
    "../theme/tokens": "export const fonts={}, space={};",
    "../lib/mobileOfficialRelay": 'export const getMobileOfficialRelayUrl=()=>"";',
    "../lib/routerReadiness": "export const mobileRouter={};",
    "../lib/safeWindowDimensions": "export const useSafeWindowDimensions=()=>({width:390,height:844});",
    "../lib/store": 'export const useSettings=select=>select({lastServer:"https://last.example.com"});',
    "../lib/mobilePairingMode": "export const resolvePairSuccessPresentation=()=>null;",
    "../lib/session": `
      export const defaultDeviceName=()=>"Viewer", friendlyError=()=>"offline";
      export async function completePairing(server, code) {
        globalThis.b33MobileInvite.calls.push([server, code]);
        throw new Error("offline");
      }`,
  },
});
const { default: ConnectScreen } = await import("../src/app/connect.tsx");
const { parseMobilePairInput } = await import("../src/lib/mobilePairInput.ts");
const { parsePairInput, pairAppLink, pairLink } = await import("@herdr-pocket/protocol");

test("手机粘贴工作台地址后显示邀请来源，点击才配对，不复用上次服务器或无效草稿", async () => {
  const render = () => host.render(ConnectScreen, {});
  const paste = async () => {
    const input = findNodes(render(), node => node.props.accessibilityLabel === "邀请链接或配对码")[0];
    assert.ok(input);
    const trailing = input.props.trailing as { props: { onPress: () => Promise<void> } };
    await trailing.props.onPress();
  };
  const submit = () => {
    const button = findNodes(render(), node => node.tag === "Button" && collectText(node.children) === "用配对码连接")[0];
    assert.ok(button);
    return button.props;
  };
  await paste();
  assert.ok(collectText(render()).includes(new URL(server).host + "/team/pocket"));
  assert.equal(submit().disabled, false);
  assert.equal(env.calls.length, 0);
  await (submit().onPress as () => Promise<void>)();
  assert.deepEqual(env.calls, [[server, code]]);
  env.clipboard = web + "&approve=join";
  await paste();
  assert.equal(submit().disabled, true);
  assert.equal(env.calls.length, 1);
});

test("网页查看端仅用于手机配对，保留普通码、原二维码、旧深链及通用协议边界", () => {
  for (const link of [web, server + "/app/?pair=" + code]) {
    assert.deepEqual(parseMobilePairInput(link), { server, code, webInvite: true });
    assert.equal(parsePairInput(link), null);
  }
  for (const legacy of [pairLink(server, code), pairAppLink(server, code), server + " " + code, code]) {
    assert.deepEqual(parseMobilePairInput(legacy), parsePairInput(legacy));
  }
  for (const bad of [
    server + "/login?pair=" + code, server + "/j/" + code + "#pair=" + code,
    server + "?pair=" + code, web + "&token=x", web + "&kind=host", web + "&pair=" + code,
    server + "/app/?approve=join#pair=" + code, server + "/app/#pair=bad",
    server + "/app/?code=" + code, server + "/app/#code=" + code,
    web.replace("https://", "https://user@"), web.replace("/team/", "/../"),
  ]) assert.equal(parseMobilePairInput(bad), null, bad);
});
