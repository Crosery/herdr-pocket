import assert from "node:assert/strict";
import test from "node:test";
import type { MobilePhoneSkinPalette } from "../src/lib/mobilePhoneSkins";
import {
  collectText, createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  findNodes, installMobileTsxHooks, type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
const owner = { identityId: "owner", displayName: "主助理私有身份", fingerprint: "private-fingerprint" };
const ticket = (inviteOwner = owner.identityId, kind = "dm") => ({
  invite: { creator: { identityId: inviteOwner }, kind, expiresAt: Date.now() + 50000 }, url: "fixture:" + inviteOwner,
});
const preview = () => ({
  preview: { creator: { displayName: "受邀伙伴", identityId: "peer" }, expiresAt: Date.now() + 50000, kind: "dm" },
  pairwiseFingerprint: "synthetic-pairwise",
});
function newPartnerState() {
  return {
    reads: 0, issues: 0, reviews: 0, accepts: 0, copied: [] as string[], opened: [] as string[],
    ready: true, initializing: false, vaultLocked: false, identity: owner,
    peers: [{ peerIdentityId: "peer", displayName: "私有伙伴", fingerprint: "test-fp" }],
    rooms: [{ id: "dm_peer", kind: "dm" }], unreadByRoom: {},
    activeInvite: ticket() as ReturnType<typeof ticket> | null,
    pendingInvitePreview: null as ReturnType<typeof preview> | null,
    dismissPendingInvite() { this.pendingInvitePreview = null; },
    async createInvite() { this.issues++; this.activeInvite = ticket(); },
    async revokeActiveInvite() { this.activeInvite = null; },
    async previewInvite() { this.reviews++; return this.pendingInvitePreview = preview(); },
    async acceptPendingInvite() {
      this.accepts++; this.pendingInvitePreview = null;
      return { peer: { displayName: "受邀伙伴" }, room: { id: "dm_partner" } };
    },
    setActiveRoom() {}, ensureInitialized: async () => true,
  };
}
installMobileTsxHooks({
  namespace: "mobile-team-partners",
  stubs: {
    react: createVirtualReactHostSource("mobilePartnerHost"), "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": "export const StyleSheet={create:o=>o},ScrollView='scroll',View='view',TextInput='input',Pressable='button',Image='image',Share={};",
    "react-native-paper": "export const Text='text';", "@expo/vector-icons": "export const MaterialCommunityIcons='icon';",
    "react-native-qrcode-svg": "export default 'qr'",
    "expo-clipboard": "export async function setStringAsync(value){globalThis.mobilePartnerState.copied.push(value);return true;}",
    "../lib/assistant": "export const useAssistant=fn=>fn({teaHouseEnabled:true}),setTeaHouseEnabled=async()=>{};",
    "../lib/store": "export const useSettings=fn=>fn({});",
    "../lib/teaHouse": `
      const read=()=>globalThis.mobilePartnerState;
      export const useTeaHouse=Object.assign(fn=>{read().reads++;return fn(read())},{getState:read});`,
    "../lib/teaHouseHelpers": `
      export const TEA_INVITE_COUNTDOWN_TICK_MS=10000, filterPeersExcludingSelf=p=>p,filterPinnedPeersExcludingSelf=()=>[],
        formatInviteCountdownMmSs=()=>"00:50",resolveMobileSyncedTeaSelfAvatar=()=>null,resolveTeaDmRoomId=()=>"dm_peer",
        resolveTeaMonogram=()=>"人",resolveTeaPeerStatusLine=()=>"",resolveTeaProfileAvatarOption=()=>null,
        resolveTeaRoomTitle=()=>"",splitTeaRoomsByKind=()=>({groupRooms:[]});`,
    "../lib/liveAvatarPresets": "export const MOBILE_LIVE_AVATAR_ASSETS={};",
    "../theme/tokens": "export const fonts={};",
    "../theme/pocketMotion": "export const resolveTactilePressScale=()=>1,triggerCommitHaptic=()=>{};",
    "./MobileLivingCompanion": "export const resolveMobileCompanionStaticPoster=()=>null;",
  },
});
const { MobilePhonePartnerTab } = await import("../src/components/MobilePhonePartnerTab.tsx");
type Button = { onPress: () => void; disabled?: boolean; onChangeText: (value: string) => void };
function partners() {
  host.reset();
  const state = newPartnerState();
  Object.assign(globalThis, { mobilePartnerHost: host, mobilePartnerState: state });
  let back: (() => boolean) | null = null;
  let tree: RenderedNode[] = [];
  const paint = (assistantId = "main") => {
    tree = host.render(MobilePhonePartnerTab, {
      assistantName: "主助理", assistantId, skin: {} as MobilePhoneSkinPalette, reducedMotion: true, isDark: false,
      onOpenPartnerRoom: (id: string) => state.opened.push(id),
      onRegisterBackHandler: (fn: (() => boolean) | null) => { back = fn; },
    });
    host.flushEffects();
    return collectText(tree);
  };
  const get = (id: string) => findNodes(tree, n => n.props.testID === "phone-partner-" + id)[0]?.props as Button | undefined;
  const flush = async () => { await new Promise(r => setTimeout(r, 0)); paint(); };
  async function click(id: string) {
    const button = get(id);
    assert.ok(button && !button.disabled, "missing or disabled: " + id);
    button.onPress(); paint(); await flush();
  }
  return { state, paint, click, get, back: () => back?.(), flush,
    qr: () => findNodes(tree, n => n.tag === "qr").map(n => n.props.value),
    peer: () => findNodes(tree, n => n.tag === "button" && collectText([n]).includes("私有伙伴"))[0]?.props as Button,
  };
}
test("a specialist cannot mount any main-phone selectors; vault lock and unready state hide names", () => {
  const h = partners();
  try {
    assert.equal(h.paint("alpha"), "");
    assert.equal(h.state.reads, 0);
    h.state.vaultLocked = true;
    assert.equal(h.paint().includes("私有"), false);
    h.state.vaultLocked = false; h.state.ready = false;
    assert.equal(h.paint().includes("私有"), false);
    h.state.ready = true;
    assert.ok(h.paint().includes("私有伙伴"));
    h.peer().onPress(); h.paint();
    h.get("profile-send-btn")!.onPress();
    assert.deepEqual(h.state.opened, ["dm_peer"]);
    assert.equal(h.paint("alpha"), "");
  } finally { host.reset(); }
});
test("show only an unexpired, self-owned DM invitation; incoming links never appear on the outgoing ticket", async () => {
  const h = partners();
  try {
    h.paint(); await h.click("quick-add-btn"); await h.click("show-invite");
    assert.ok(h.get("invite-ticket"));
    assert.equal(h.get("invite-input"), undefined);
    assert.deepEqual(h.qr(), ["fixture:owner"]);
    assert.equal(h.state.issues, 0);
    await h.click("copy");
    assert.deepEqual(h.state.copied, ["fixture:owner"]);
    const oldCopy = h.get("copy")!;
    h.state.activeInvite = ticket("other");
    oldCopy.onPress(); await h.flush();
    assert.deepEqual(h.qr(), []);
    assert.deepEqual(h.state.copied, ["fixture:owner"]);
    h.state.activeInvite = ticket("owner", "group"); h.paint();
    assert.deepEqual(h.qr(), []);
    h.state.activeInvite = ticket(); h.state.activeInvite.invite.expiresAt = 1; h.paint();
    assert.deepEqual(h.qr(), []);
    assert.equal(h.get("copy")?.disabled, true);
    assert.ok(h.back());
    h.paint(); assert.ok(h.get("self-card"));
  } finally { host.reset(); }
});
test("receiving a link is preview-only until explicit confirmation, rejects stale and expired invitations", async () => {
  const h = partners();
  try {
    h.paint(); await h.click("quick-add-btn"); await h.click("accept-invite");
    assert.equal(h.get("invite-ticket"), undefined);
    h.get("invite-input")!.onChangeText("fixture:other"); h.paint();
    await h.click("preview");
    assert.ok(h.get("handshake-preview"));
    assert.equal(h.state.reviews, 1);
    assert.equal(h.state.accepts, 0);
    assert.equal(h.state.issues, 0);
    assert.deepEqual(h.qr(), []);
    const old = h.get("confirm")!;
    h.state.pendingInvitePreview = preview();
    old.onPress(); await h.flush();
    assert.equal(h.state.accepts, 0);
    h.state.pendingInvitePreview.preview.expiresAt = 1;
    await h.click("confirm");
    assert.equal(h.state.accepts, 0);
    h.get("invite-input")!.onChangeText("fixture:next"); h.paint();
    assert.equal(h.get("handshake-preview"), undefined);
    await h.click("preview"); await h.click("confirm");
    assert.equal(h.state.accepts, 1);
    assert.deepEqual(h.state.opened, ["dm_partner"]);
  } finally { host.reset(); }
});
