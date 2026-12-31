/**
 * B32 Permanent Desktop Companion Phone UI Regression Suite (Unit + Real Headless Chromium Light & Dark):
 * - Verifies circular real image avatars + graceful circular monogram fallback for owner, group members,
 *   group header, account route bar, and assistant replies (zero RadioReceiver placeholder icon).
 * - Verifies generation failure shows a single clear "生成失败" stamp without contradictory "发送失败".
 * - Verifies subpath Relay avatar URL resolution (`/v1/assistant/social-phone/avatar/...`).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const TINY_PNG_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const entry = String.raw`
import { createElement as h, createRef } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { AssistantPhoneThreadPane } from "/src/components/AssistantPhoneThreadPane.tsx";
import { RadioPhoneInbox } from "/src/components/RadioPhoneInbox.tsx";
import { resolveSocialPhoneAssetUrl } from "/src/lib/assistantPhoneClient.ts";
import { assistantPhoneStore, hydrateSocialPhoneSnapshot, upsertSocialPhoneThread } from "/src/lib/assistantPhoneState.ts";
import { pickPhoneAvatarInitial } from "/src/components/PhoneCircularAvatar.tsx";
import "/src/styles/tokens.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/phone-standard.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-phone.css";
import "/src/styles/radio-pages.css";

const TINY = ${JSON.stringify(TINY_PNG_DATA_URI)};
const thread = {
  id: "sp:main:fb_1:feishu:oc_collab",
  assistantId: "main",
  bindingId: "fb_1",
  connectorId: "conn_1",
  roomId: "oc_collab",
  channel: "feishu",
  channelLabel: "飞书",
  title: "协作测试群",
  chatType: "group",
  avatarInitial: "协",
  groupAvatarUrl: TINY,
  accountAvatarUrl: TINY,
  accountDisplayName: "Herdr Pocket 助理",
  timeLabel: "16:11",
  senderSummary: "主人",
  snippet: "测试",
  unreadCount: 0,
  status: "unreplied",
  takenOver: false,
  messages: [
    {
      id: "m_owner_img",
      senderKind: "external",
      senderName: "主人",
      senderAvatarUrl: TINY,
      text: "测试",
      timeLabel: "16:11",
      statusTag: "生成失败",
      deliveryState: "failed",
    },
    {
      id: "m_peer_fallback",
      senderKind: "external",
      senderName: "林示例",
      text: "看看群成员头像兜底",
      timeLabel: "16:12",
    },
    {
      id: "m_asst",
      senderKind: "assistant",
      senderName: "小羊",
      text: "收到，已经走自然文字回复啦。",
      timeLabel: "16:12",
      deliveryState: "sent",
      statusTag: "自动回复",
    },
    {
      id: "m_owner_takeover",
      senderKind: "owner_takeover",
      senderName: "你",
      text: "补一句说明",
      timeLabel: "16:13",
      deliveryState: "failed",
    },
  ],
};

const phone = {
  open: true,
  presenceMode: "pinned",
  activeAssistantId: "main",
  activeChannel: "all",
  activeAccountId: null,
  activeThreadId: thread.id,
  accountRosterOpen: false,
  accountSearchQuery: "",
  threads: [thread],
  assistants: [{ id: "main", name: "小羊", roleLabel: "主助理", avatarSrc: TINY, connectedChannels: ["feishu"] }],
  accounts: [{ id: "fb_1", bindingId: "fb_1", connectorId: "conn_1", assistantId: "main", channel: "feishu", channelLabel: "飞书", displayName: "Herdr Pocket 助理", avatarUrl: TINY, liveState: "connected", enabled: true, unreadCount: 0, pendingCount: 0 }],
  draftsByKey: {},
  scrollByKey: {},
  editingApprovalId: null,
  approvalEditText: "",
  promotePreview: null,
  lightboxImage: null,
  settledApprovalIds: {},
  liveActivity: null,
  seenOpSeqByOpId: {},
  recentTracesByAssistant: {},
  dismissedTurnIds: {},
  hoverPaused: false,
  lastCloseWasManual: false,
  nudgeTick: 0,
  serverBacked: false,
  previewActive: true,
  previewOnlineCount: 1,
};

const root = createRoot(document.querySelector("#test"));
flushSync(() =>
  root.render(
    h("div", { style: { display: "flex", gap: 16, padding: 12, width: 760 } },
      h("div", { className: "ap-shell", "data-standard": "true", style: { width: 340, height: 560 } },
        h("div", { className: "ap-screen" },
          h(AssistantPhoneThreadPane, {
            thread,
            currentAssistant: phone.assistants[0],
            assistantActiveAvatarSrc: TINY,
            activeThreadAccount: phone.accounts[0],
            activeThreadIsoKey: "iso_1",
            phone,
            isDrafting: false,
            threadScrollRef: createRef(),
            onSendTakeover: () => {},
          })
        )
      ),
      h("div", { className: "ap-shell", "data-standard": "true", style: { width: 340, height: 560 } },
        h("div", { className: "ap-screen" },
          h(RadioPhoneInbox, {
            rows: [{ kind: "social", key: thread.id, at: Date.now(), thread }],
            filter: "all",
            name: "小羊",
            assistantId: "main",
            accounts: phone.accounts,
            onRead: () => {},
            onTeam: () => {},
            teamAvatar: () => undefined,
            onPartner: () => {},
            onBrief: () => {},
            liveStatus: "",
          })
        )
      )
    )
  )
);

window.run = (theme) => {
  document.documentElement.dataset.theme = theme;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const headAvatar = document.querySelector('[data-testid="assistant-phone-thread-avatar"]');
  const routeAvatar = document.querySelector(".ap-route-avatar");
  const msgAvatars = Array.from(document.querySelectorAll(".ap-msg-meta .ap-msg-mini-avatar"));
  const rowAvatars = Array.from(document.querySelectorAll(".ap-row-avatar-wrap .ap-row-avatar-img"));
  const imprints = Array.from(document.querySelectorAll(".rd-imprint")).map((el) => el.textContent?.trim() ?? "");
  const checkCircle = (el) => {
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      tag: el.tagName,
      kind: el.getAttribute("data-avatar-kind"),
      fallback: el.getAttribute("data-avatar-fallback") === "true",
      text: el.textContent?.trim() || "",
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      radius: cs.borderRadius,
      inBounds: rect.left >= 0 && rect.top >= 0 && rect.right <= vw && rect.bottom <= vh,
    };
  };
  return {
    resolvedSubpath: resolveSocialPhoneAssetUrl("/v1/assistant/social-phone/avatar/abcdef0123456789abcdef0123456789", "https://pocket.example.com/pocket"),
    resolvedAbs: resolveSocialPhoneAssetUrl("https://pocket.example.com/avatar.png", "https://pocket.example.com/pocket"),
    rejectedJs: resolveSocialPhoneAssetUrl("javascript:alert(1)", "https://pocket.example.com/pocket"),
    rejectedProtoRel: resolveSocialPhoneAssetUrl("//evil.example/x.png", "https://pocket.example.com/pocket"),
    rejectedSvgData: resolveSocialPhoneAssetUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", "https://pocket.example.com/pocket"),
    upsertPreservesAccountAvatar: (() => {
      const saved = assistantPhoneStore.get();
      assistantPhoneStore.set((s) => ({ ...s, previewActive: false, serverBacked: true }));
      hydrateSocialPhoneSnapshot({ assistants: phone.assistants, accounts: phone.accounts, threads: [thread], onlineChannelCount: 1 });
      upsertSocialPhoneThread({ ...thread, accountAvatarUrl: undefined, groupAvatarUrl: undefined, unreadCount: 0 });
      const after = assistantPhoneStore.get().threads[0];
      assistantPhoneStore.set(() => saved);
      return Boolean(after?.accountAvatarUrl === TINY && after?.groupAvatarUrl === TINY);
    })(),
    initialOwner: pickPhoneAvatarInitial("主人", "owner"),
    initialPeer: pickPhoneAvatarInitial("林示例", "external"),
    headAvatar: checkCircle(headAvatar),
    routeAvatar: checkCircle(routeAvatar),
    msgAvatars: msgAvatars.map(checkCircle),
    rowAvatars: rowAvatars.map(checkCircle),
    imprints,
    hasRadioIconInMeta: Boolean(document.querySelector(".ap-msg-meta svg")),
  };
};
`;

test("Companion Phone renders circular real & fallback avatars across Light/Dark themes and removes contradictory 生成失败+发送失败 badge", async (t) => {
  await runRendererProbe(
    t,
    {
      entry,
      entries: [
        "src/components/AssistantPhoneThreadPane.tsx",
        "src/components/RadioPhoneInbox.tsx",
        "src/components/RadioDispatch.tsx",
        "src/components/PhoneCircularAvatar.tsx",
      ],
    },
    async (page) => {
      for (const theme of ["light", "dark"] as const) {
        const res = await page.evalJson(`run("${theme}")`) as {
          resolvedSubpath: string;
          resolvedAbs: string;
          rejectedJs: string | undefined;
          rejectedProtoRel: string | undefined;
          rejectedSvgData: string | undefined;
          upsertPreservesAccountAvatar: boolean;
          initialOwner: string;
          initialPeer: string;
          headAvatar: { tag: string; width: number; height: number; inBounds: boolean } | null;
          routeAvatar: { tag: string; width: number; height: number; inBounds: boolean } | null;
          msgAvatars: Array<{ tag: string; kind: string; fallback: boolean; text: string; width: number; height: number; inBounds: boolean }>;
          rowAvatars: Array<{ tag: string; width: number; height: number; inBounds: boolean }>;
          imprints: string[];
          hasRadioIconInMeta: boolean;
        };

        assert.equal(
          res.resolvedSubpath,
          "https://pocket.example.com/pocket/v1/assistant/social-phone/avatar/abcdef0123456789abcdef0123456789",
        );
        assert.equal(res.resolvedAbs, "https://pocket.example.com/avatar.png");
        assert.equal(res.rejectedJs, undefined, "javascript: scheme MUST be rejected");
        assert.equal(res.rejectedProtoRel, undefined, "protocol-relative // URL MUST be rejected");
        assert.equal(res.rejectedSvgData, undefined, "SVG data URI MUST be rejected");
        assert.equal(res.upsertPreservesAccountAvatar, true, "upsertSocialPhoneThread must preserve resolved avatars");
        assert.equal(res.initialOwner, "主");
        assert.equal(res.initialPeer, "林");

        assert.equal(res.hasRadioIconInMeta, false, `${theme}: must not render legacy RadioReceiver SVG in message meta`);
        assert.equal(res.headAvatar?.tag, "IMG", `${theme}: group header must render real image avatar`);
        assert.ok(res.headAvatar && res.headAvatar.width >= 24 && res.headAvatar.inBounds);
        assert.equal(res.routeAvatar?.tag, "IMG", `${theme}: account route bar must render real bot avatar`);
        assert.equal(res.rowAvatars.length, 1);
        assert.equal(res.rowAvatars[0]!.tag, "IMG", `${theme}: inbox row must render real group avatar`);

        assert.equal(res.msgAvatars.length, 4, `${theme}: every non-continuation message must have an avatar`);
        // 1) Owner with real avatar URL -> IMG
        assert.equal(res.msgAvatars[0]!.tag, "IMG");
        assert.ok(res.msgAvatars[0]!.width >= 20 && res.msgAvatars[0]!.height >= 20 && res.msgAvatars[0]!.inBounds);
        // 2) Peer without URL -> circular initial fallback "林"
        assert.equal(res.msgAvatars[1]!.fallback, true);
        assert.equal(res.msgAvatars[1]!.text, "林");
        assert.ok(res.msgAvatars[1]!.width >= 20 && res.msgAvatars[1]!.height >= 20 && res.msgAvatars[1]!.inBounds);
        // 3) Assistant with companion avatar -> IMG
        assert.equal(res.msgAvatars[2]!.tag, "IMG");
        // 4) Owner takeover without image -> circular owner fallback "你"
        assert.equal(res.msgAvatars[3]!.fallback, true);
        assert.equal(res.msgAvatars[3]!.text, "你");
        assert.equal(res.msgAvatars[3]!.kind, "owner");

        // Inbound generation failure MUST show single "生成失败" without contradictory "发送失败"
        assert.match(res.imprints[0]!, /生成失败/);
        assert.doesNotMatch(res.imprints[0]!, /发送失败/);
        // Outbound owner takeover send failure MUST still show "发送失败"
        assert.match(res.imprints[3]!, /发送失败/);
      }
    },
  );
});
