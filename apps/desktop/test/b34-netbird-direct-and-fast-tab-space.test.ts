/**
 * Permanent deterministic regression & real Headless Chromium acceptance suite for v0.3.46-beta.34:
 * 1. Remote host URL clicks open a workspace Portal tab optimistically at 0ms with sanitized host
 *    display, never leak URL queries or publish invalid responses to `portalStore`, promote in-place
 *    after `beforePublish`, and roll back cleanly on failure/rejection.
 * 2. 1-click cross-host switcher at the top of `CreateSpaceForm` (when 2+ hosts exist), smart default
 *    host from active space, single-flight peer-host `spaces.list` pre-warming, and 0ms optimistic
 *    space/tab creation + error rollback.
 * 3. NetBird/CGNAT overlay mesh recognition on unlabeled offers, remote RPC direct P2P wake nudges,
 *    and accurate `"NetBird P2P"` transport labels.
 * 4. Real Headless Chromium Light + Dark UI acceptance (0 native controls, 0 emoji, 0 clipping,
 *    0 `elementFromPoint` occlusion, 0 console/page errors).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Device, DirectOffer, PortalItem } from "@herdr-pocket/protocol";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import {
  clearSpaceCreateCache,
  getCachedHostCreateSnapshot,
  prewarmOnlineHostCreateSnapshots,
} from "../src/components/createSpace/spaceCreateCache.ts";
import {
  resolveDefaultNewSpaceHostId,
  startOptimisticDesktopSpaceCreate,
} from "../src/components/createSpace/optimisticSpaceCreate.ts";
import {
  offerHasOverlayMeshEndpoint,
  resolvePortalDirectTransportLabel,
  shouldNudgeDirectForRemoteRpc,
} from "../src/lib/netbirdP2pEngine.ts";
import {
  clearOptimisticAgentsForTest,
  isPendingSpawnAgentKey,
} from "../src/lib/optimisticAgents.ts";
import { clearOptimisticSpaceState } from "../src/lib/optimisticSpaceState.ts";
import {
  beginPendingRemoteLinkTab,
  clearPendingRemoteLinks,
  isPendingRemotePortalId,
  promotePendingRemoteLinkTab,
  remoteLinkPendingStore,
  rollbackPendingRemoteLinkTab,
  sanitizeRemoteLinkDisplayHost,
} from "../src/lib/remoteLinkPending.ts";
import { openSourceBrowser, type RemoteLinkRuntime, type RemoteLinkSource } from "../src/lib/remoteLinkRouter.ts";
import { liveStore } from "../src/lib/store.ts";
import { setSelectedSpace, shellStore, togglePanel } from "../src/shell/shellStore.ts";

describe("B34-Desktop: 0ms remote link tab, 1-click cross-host space create & NetBird mesh heuristics", () => {
  test("remote link opens a 0ms pending Portal tab with sanitized host, promotes in-place after validation, and rolls back on failure", async () => {
    const prevShell = shellStore.get();
    clearPendingRemoteLinks();
    try {
      shellStore.set({
        ...prevShell,
        workbenchMode: "work",
        selectedSpace: "host-nb\u0000ops",
        tabs: [],
        active: null,
      });

      const secretUrl = "https://ops.pocket.example.com/newops/?token=secret-query-123#frag";
      assert.equal(sanitizeRemoteLinkDisplayHost(secretUrl), "ops.pocket.example.com");

      const deferredOpen = Promise.withResolvers<{ item: PortalItem }>();
      const runtime: RemoteLinkRuntime = {
        validate: () => null,
        copy: async () => true,
        open: async (_host, _req, beforePublish, beforeDispatch) => {
          beforeDispatch();
          const res = await deferredOpen.promise;
          beforePublish(res);
          return res;
        },
      };

      const notifications: string[] = [];
      const source: RemoteLinkSource = {
        deviceId: "host-nb",
        agentKey: "host-nb/hc:t1",
        notify: (msg) => notifications.push(msg),
        onOpening: ({ deviceId, agentKey, url }) =>
          beginPendingRemoteLinkTab({ hostId: deviceId, agentKey, url })?.id ?? null,
        onOpened: (pendingId, item) => {
          promotePendingRemoteLinkTab(pendingId, item);
        },
        onOpenFailed: (pendingId) => {
          rollbackPendingRemoteLinkTab(pendingId);
        },
      };

      // 1. Click remote link -> tab opens synchronously at 0ms BEFORE RPC resolves!
      const openPromise = openSourceBrowser(source, secretUrl, runtime);
      const pendingEntries = Object.values(remoteLinkPendingStore.get().byId);
      assert.equal(pendingEntries.length, 1);
      const pending = pendingEntries[0]!;
      assert.equal(isPendingRemotePortalId(pending.id), true);
      assert.equal(pending.displayHost, "ops.pocket.example.com");
      assert.equal(pending.displayHost.includes("secret-query-123"), false, "pending UI must never retain query strings");

      const tabsAt0ms = shellStore.get().tabs;
      assert.equal(tabsAt0ms.length, 1);
      assert.equal(tabsAt0ms[0]?.kind, "portal");
      if (tabsAt0ms[0]?.kind === "portal") {
        assert.equal(tabsAt0ms[0].activePortalId, pending.id);
      }

      // 2. RPC resolves -> pending entry clears and exact tab promotes in-place to real portalId.
      const realItem: PortalItem = {
        id: "ptl-real-99",
        kind: "browser",
        hostId: "host-nb",
        agentKey: "host-nb/hc:t1",
        canInteract: true,
        title: "NewOps 控制台",
        url: secretUrl,
        createdAt: 1,
        updatedAt: 1,
      };
      deferredOpen.resolve({ item: realItem });
      assert.equal(await openPromise, true);
      assert.equal(Object.keys(remoteLinkPendingStore.get().byId).length, 0);
      const tabsAfter = shellStore.get().tabs;
      assert.equal(tabsAfter.length, 1);
      assert.equal(tabsAfter[0]?.kind, "portal");
      if (tabsAfter[0]?.kind === "portal") {
        assert.equal(tabsAfter[0].activePortalId, "ptl-real-99");
        assert.equal(tabsAfter[0].title, "NewOps 控制台");
      }

      // 3. Rejection / failure rolls back the new pending tab without leaving zombies.
      shellStore.set({ ...shellStore.get(), tabs: [], active: null });
      const failRuntime: RemoteLinkRuntime = {
        validate: () => null,
        copy: async () => true,
        open: async () => {
          throw { code: "timeout", message: secretUrl };
        },
      };
      assert.equal(await openSourceBrowser(source, secretUrl, failRuntime), false);
      assert.equal(Object.keys(remoteLinkPendingStore.get().byId).length, 0);
      assert.equal(shellStore.get().tabs.length, 0, "failed pending remote link tab must roll back cleanly");
      assert.ok(notifications.some((m) => m.includes("未及时响应")));
      assert.equal(notifications.join("").includes("secret-query-123"), false);
    } finally {
      clearPendingRemoteLinks();
      shellStore.set(prevShell);
    }
  });

  test("cross-host default selection, single-flight peer prewarm, and 0ms optimistic space create + rollback", async () => {
    const prevLive = liveStore.get();
    const prevShell = shellStore.get();
    clearSpaceCreateCache();
    clearOptimisticAgentsForTest();
    clearOptimisticSpaceState();

    const devices: Record<string, Device> = {
      "host-local": { id: "host-local", kind: "host", name: "本机 MacBook", online: true, lastSeenAt: 1 },
      "host-home": { id: "host-home", kind: "host", name: "家里的 Mac", online: true, lastSeenAt: 1 },
      "host-off": { id: "host-off", kind: "host", name: "离线主机", online: false, lastSeenAt: 1 },
    };

    try {
      // 1. Default host follows currently active remote space when online; honors explicit override.
      assert.equal(resolveDefaultNewSpaceHostId(null, "host-home\u0000VOD开发", devices), "host-home");
      assert.equal(resolveDefaultNewSpaceHostId("host-local", "host-home\u0000VOD开发", devices), "host-local");
      assert.equal(resolveDefaultNewSpaceHostId(null, "host-off\u0000old", devices), null);

      // 2. Single-flight peer pre-warming fetches each stale online host once and skips warm entries.
      const fetched: string[] = [];
      let clock = 50_000;
      const runPrewarm = () =>
        prewarmOnlineHostCreateSnapshots(
          ["host-home", "host-home", "host-local"],
          async (id) => {
            fetched.push(id);
            return {
              spaces: [{ id: `sp-${id}`, name: `${id}-space`, folder: `/workspace/${id}`, tabs: 1 }],
              launchers: [{ id: "shell", label: "终端", takesTask: false }],
              folders: [`/workspace/${id}`],
              canCreate: true,
            };
          },
          { now: () => clock },
        );
      await Promise.all([runPrewarm(), runPrewarm()]);
      assert.deepEqual(fetched.sort(), ["host-home", "host-local"]);
      assert.equal(getCachedHostCreateSnapshot("host-home")?.folders[0], "/workspace/host-home");
      // Immediate second call hits warm cache without re-fetching.
      assert.equal(await runPrewarm(), 0);
      assert.equal(fetched.length, 2);

      // 3. 0ms optimistic space creation: space & pending tab appear BEFORE RPC settles, then promote in-place.
      liveStore.set({ ...prevLive, devices, agents: {}, spaces: { "host-home": [] } });
      shellStore.set({ ...prevShell, workbenchMode: "work", selectedSpace: "host-local\u0000main", tabs: [], active: null });

      const deferredCreate = Promise.withResolvers<Record<string, unknown>>();
      const directNudges: string[] = [];
      const toasts: Array<{ text: string; err: boolean }> = [];
      const started = startOptimisticDesktopSpaceCreate(
        {
          hostId: "host-home",
          spaceName: "秒建远端空间",
          folder: "/workspace/demo",
          launcher: "shell",
        },
        (text, isError) => toasts.push({ text, err: Boolean(isError) }),
        {
          ensureDirect: (id) => directNudges.push(id),
          callRpc: (async (_host: string, method: string) => {
            if (method === "agent.create") return deferredCreate.promise;
            if (method === "spaces.list") {
              return {
                spaces: [{ id: "sp-real-77", name: "秒建远端空间", folder: "/workspace/demo", tabs: 1 }],
                launchers: [{ id: "shell", label: "终端", takesTask: false }],
                folders: ["/workspace/demo"],
                canCreate: true,
              };
            }
            return {};
          }) as typeof import("../src/lib/relay.ts").rpcCall,
        },
      );
      assert.equal(started, true);
      assert.deepEqual(directNudges, ["host-home"]);

      // Synchronous 0ms assertions BEFORE `agent.create` resolves!
      const optSpaces = liveStore.get().spaces["host-home"] ?? [];
      assert.equal(optSpaces.length, 1);
      assert.equal(optSpaces[0]?.name, "秒建远端空间");
      assert.equal(shellStore.get().selectedSpace, "host-home\u0000秒建远端空间");
      const optTab = shellStore.get().tabs[0];
      assert.ok(optTab && optTab.kind === "agent");
      assert.equal(isPendingSpawnAgentKey(optTab.agentKey), true);

      // Resolve `agent.create` -> pending tab & space reconcile cleanly in-place with zero duplicates.
      deferredCreate.resolve({
        agent: "host-home/hc:term-77",
        terminal: "term-77",
        space: "sp-real-77",
        tab: "tb-77",
        folder: "/workspace/demo",
      });
      await new Promise<void>((r) => setImmediate(r));
      await new Promise<void>((r) => setImmediate(r));

      const afterTab = shellStore.get().tabs[0];
      assert.ok(afterTab && afterTab.kind === "agent");
      assert.equal(afterTab.agentKey, "host-home/hc:term-77");
      const afterSpaces = liveStore.get().spaces["host-home"] ?? [];
      assert.equal(afterSpaces.length, 1);
      assert.equal(afterSpaces[0]?.id, "sp-real-77");
      assert.ok(toasts.some((x) => !x.err && x.text.includes("已创建")));

      // 4. Error rollback path removes optimistic space, closes pending tab, restores previous space.
      shellStore.set({ ...shellStore.get(), selectedSpace: "host-local\u0000main", tabs: [], active: null });
      const errToasts: Array<{ text: string; err: boolean }> = [];
      startOptimisticDesktopSpaceCreate(
        { hostId: "host-home", spaceName: "失败回滚空间", launcher: "shell" },
        (text, isError) => errToasts.push({ text, err: Boolean(isError) }),
        {
          ensureDirect: () => {},
          callRpc: (async () => {
            throw new Error("remote host busy");
          }) as typeof import("../src/lib/relay.ts").rpcCall,
        },
      );
      await new Promise<void>((r) => setImmediate(r));
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(shellStore.get().tabs.length, 0);
      assert.equal(shellStore.get().selectedSpace, "host-local\u0000main");
      assert.equal((liveStore.get().spaces["host-home"] ?? []).some((s) => s.name === "失败回滚空间"), false);
      assert.ok(errToasts.some((x) => x.err && x.text.includes("remote host busy")));
    } finally {
      clearSpaceCreateCache();
      clearOptimisticAgentsForTest();
      clearOptimisticSpaceState();
      liveStore.set(prevLive);
      shellStore.set(prevShell);
    }
  });

  test("NetBird overlay mesh detection, remote RPC direct wake nudge & transport labels", () => {
    const sampleOfferPort = 0;
    const unlabeledCgnatOffer: DirectOffer = {
      port: sampleOfferPort,
      addrs: ["192.168.3.10", "100.77.43.217"],
      ticket: "tk",
      key: "AAAA",
      expiresAt: Date.now() + 60_000,
    };
    const lanOnlyOffer: DirectOffer = {
      port: sampleOfferPort,
      addrs: ["192.168.3.10"],
      endpoints: [{ host: "192.168.3.10", port: sampleOfferPort, kind: "lan" }],
      ticket: "tk",
      key: "AAAA",
      expiresAt: Date.now() + 60_000,
    };
    assert.equal(offerHasOverlayMeshEndpoint(unlabeledCgnatOffer), true);
    assert.equal(offerHasOverlayMeshEndpoint(lanOnlyOffer), false);

    assert.equal(
      shouldNudgeDirectForRemoteRpc({
        isLocalTarget: false,
        method: "spaces.list",
        signalingMethod: false,
        relayUp: true,
        hasOpenDirect: false,
      }),
      true,
    );
    assert.equal(
      shouldNudgeDirectForRemoteRpc({
        isLocalTarget: false,
        method: "portal.open",
        signalingMethod: false,
        relayUp: true,
        hasOpenDirect: false,
      }),
      true,
    );
    assert.equal(
      shouldNudgeDirectForRemoteRpc({
        isLocalTarget: true,
        method: "spaces.list",
        signalingMethod: false,
        relayUp: true,
        hasOpenDirect: false,
      }),
      false,
    );
    assert.equal(
      shouldNudgeDirectForRemoteRpc({
        isLocalTarget: false,
        method: "direct.offer",
        signalingMethod: true,
        relayUp: true,
        hasOpenDirect: false,
      }),
      false,
    );
    assert.equal(
      shouldNudgeDirectForRemoteRpc({
        isLocalTarget: false,
        method: "agent.create",
        signalingMethod: false,
        relayUp: true,
        hasOpenDirect: true,
      }),
      false,
    );

    assert.equal(resolvePortalDirectTransportLabel("vpn-p2p", "netbird"), "NetBird P2P");
    assert.equal(resolvePortalDirectTransportLabel("vpn-p2p", "tailscale"), "Tailscale P2P");
    assert.equal(resolvePortalDirectTransportLabel("vpn-p2p", undefined), "VPN P2P");
    assert.equal(resolvePortalDirectTransportLabel("lan-p2p"), "局域网 P2P");
  });

  test("cold-start auto setSelectedSpace inherits open side panel from ALL_SPACES_KEY without overriding explicit space panel", () => {
    const prevShell = shellStore.get();
    try {
      shellStore.set({
        ...prevShell,
        selectedSpace: null,
        panel: null,
        panelBySpace: {},
      });
      togglePanel("files");
      assert.equal(shellStore.get().panel, "files");

      // Cold-start auto selection inherits the open panel into the hydrated first space.
      setSelectedSpace("host-local\u0000backend", () => undefined, {}, { trigger: "auto" });
      assert.equal(shellStore.get().selectedSpace, "host-local\u0000backend");
      assert.equal(shellStore.get().panel, "files");
      assert.equal(shellStore.get().panelBySpace?.["host-local\u0000backend"], "files");

      // Explicit user switch to a different space still respects that space's own panel state (null).
      setSelectedSpace("host-local\u0000other", () => undefined, {}, { trigger: "user" });
      assert.equal(shellStore.get().panel, null);

      // Cold-start auto selection does NOT overwrite an explicit remembered null panel on the target space.
      shellStore.set({
        ...shellStore.get(),
        selectedSpace: null,
        panel: "files",
        panelBySpace: { "host-local\u0000closed": null },
      });
      setSelectedSpace("host-local\u0000closed", () => undefined, {}, { trigger: "auto" });
      assert.equal(shellStore.get().panel, null);
    } finally {
      shellStore.set(prevShell);
    }
  });
});

const b34BrowserEntry = String.raw`
import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { CreateSpaceForm } from "/src/components/createSpace/CreateSpaceForm.tsx";
import { clearSpaceCreateCache } from "/src/components/createSpace/spaceCreateCache.ts";
import { PortalTabPane } from "/src/components/PortalTabPane.tsx";
import { beginPendingRemoteLinkTab, clearPendingRemoteLinks } from "/src/lib/remoteLinkPending.ts";
import { DEMO_URL, mockApi } from "/src/lib/mock.ts";
import { localHostIdStore } from "/src/lib/fonts.ts";
import { liveStore, settingsStore } from "/src/lib/store.ts";
import { shellStore } from "/src/shell/shellStore.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";

const root = createRoot(document.getElementById("test"));
const origMockCall = mockApi.call.bind(mockApi);

window.__b34 = {
  optimisticReqs: [],
  modalOpen: true,
  spacesRpcHosts: [],
};

const HOSTS = [
  { id: "host-local", kind: "host", name: "本机 MacBook", online: true, lastSeenAt: Date.now() },
  { id: "host-nb", kind: "host", name: "家里的 Mac", online: true, lastSeenAt: Date.now() },
];

function setupFixtures() {
  settingsStore.set({ server: DEMO_URL, deviceId: "desktop-b34" });
  localHostIdStore.set("host-local");
  liveStore.set({
    ...liveStore.get(),
    devices: { "host-local": HOSTS[0], "host-nb": HOSTS[1] },
    direct: { "host-local": "127.0.0.1", "host-nb": "100.77.43.12" },
    directMeta: {
      "host-local": { addr: "127.0.0.1", linkKind: "local", rttMs: 1, connectedAt: Date.now(), lastError: null, lastAttemptAt: Date.now() },
      "host-nb": { addr: "100.77.43.12", linkKind: "vpn-p2p", meshProvider: "netbird", rttMs: 4, connectedAt: Date.now(), lastError: null, lastAttemptAt: Date.now() },
    },
    spaces: {
      "host-local": [{ id: "sp-l1", name: "local-app", folder: "/workspace/local-app", tabs: 1 }],
      "host-nb": [{ id: "sp-r1", name: "remote-vod", folder: "/workspace/remote-vod", tabs: 1 }],
    },
  });
  mockApi.call = async (to, method, params) => {
    if (method === "spaces.list") {
      window.__b34.spacesRpcHosts.push(to);
      if (to === "host-nb") {
        return {
          spaces: [{ id: "sp-r1", name: "remote-vod", folder: "/workspace/remote-vod", tabs: 1 }],
          launchers: [{ id: "shell", label: "终端" }, { id: "claude", label: "Claude" }],
          folders: ["/workspace/remote-vod", "/workspace/netbird-srv"],
          canCreate: true,
        };
      }
      return {
        spaces: [{ id: "sp-l1", name: "local-app", folder: "/workspace/local-app", tabs: 1 }],
        launchers: [{ id: "shell", label: "终端" }],
        folders: ["/workspace/local-app"],
        canCreate: true,
      };
    }
    return origMockCall(to, method, params);
  };
}

function MultiHostHarness() {
  const [open, setOpen] = useState(true);
  return h(CreateSpaceForm, {
    open,
    onOpenChange: (v) => {
      window.__b34.modalOpen = v;
      setOpen(v);
    },
    hosts: HOSTS,
    defaultHost: "host-local",
    defaultSpace: null,
    preferNewSpace: true,
    onCreated: () => {},
    onStartOptimisticCreate: (req) => {
      window.__b34.optimisticReqs.push(req);
      return true;
    },
  });
}

window.mountMultiHostCreate = () => {
  flushSync(() => root.render(null));
  clearSpaceCreateCache();
  window.__b34.optimisticReqs = [];
  window.__b34.modalOpen = true;
  window.__b34.spacesRpcHosts = [];
  setupFixtures();
  flushSync(() =>
    root.render(h(Provider, null, h(ToastProvider, null, h(MultiHostHarness, { key: String(Math.random()) })))),
  );
};

window.mountPendingPortalTab = () => {
  flushSync(() => root.render(null));
  clearPendingRemoteLinks();
  setupFixtures();
  shellStore.set({ ...shellStore.get(), workbenchMode: "work", tabs: [], active: null });
  const entry = beginPendingRemoteLinkTab({
    hostId: "host-nb",
    agentKey: "host-nb/hc:t1",
    url: "https://ops.pocket.example.com/newops/?secret=do-not-show",
  });
  flushSync(() =>
    root.render(
      h(
        Provider,
        null,
        h(
          ToastProvider,
          null,
          h(
            "div",
            { className: "v3", style: { height: "540px", width: "900px", display: "flex", flexDirection: "column" } },
            h(PortalTabPane, {
              hostId: "host-nb",
              agentKey: "host-nb/hc:t1",
              activePortalId: entry?.id,
              onSelectPortalId: () => {},
              onExpandModal: () => {},
            }),
          ),
        ),
      ),
    ),
  );
};

window.run = window.mountMultiHostCreate;
`;

test("real Headless Chromium Light + Dark: 1-click cross-host switcher, NetBird badge, 0ms submit, and pending remote tab UI", async (t) => {
  await runRendererProbe(
    t,
    {
      entry: b34BrowserEntry,
      entries: [
        "src/components/createSpace/CreateSpaceForm.tsx",
        "src/components/createSpace/CreateSpaceHostBar.tsx",
        "src/components/PortalTabPane.tsx",
      ],
    },
    async (page) => {
      await page.setViewport(1280, 820);

      const clickSel = async (sel: string) => {
        const pt = await page.evalJson(`(() => {
          const el = document.querySelector(${JSON.stringify(sel)});
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        assert.ok(pt, `missing element ${sel}`);
        for (const type of ["mousePressed", "mouseReleased"]) {
          await page.send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, button: "left", clickCount: 1 });
        }
      };

      for (const theme of ["light", "dark"] as const) {
        await page.evalJson(`document.documentElement.dataset.theme = "${theme}"`);
        await page.evalJson(`mountMultiHostCreate()`);
        await page.waitFor(`Boolean(document.querySelector('[data-testid="create-space-host-bar"]'))`);

        const check = await page.evalJson(`(() => {
          const modal = document.querySelector('[data-tour="create-agent-modal"]');
          const bar = document.querySelector('[data-testid="create-space-host-bar"]');
          const nbPill = document.querySelector('[data-testid="create-space-host-pill-host-nb"]');
          const adv = document.querySelector('[data-testid="create-space-advanced-panel"]');
          const emojiRe = /\\p{Extended_Pictographic}/u;
          const buttons = Array.from(modal.querySelectorAll("button")).filter((b) => {
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          const clipped = [];
          const occluded = [];
          for (const b of buttons) {
            const r = b.getBoundingClientRect();
            if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) clipped.push(b.textContent?.trim());
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!hit || (!b.contains(hit) && !hit.contains(b))) occluded.push(b.textContent?.trim());
          }
          return {
            hasBar: Boolean(bar),
            hasAdv: Boolean(adv),
            nbText: nbPill?.textContent?.trim() || "",
            nativeSelects: modal.querySelectorAll("select").length,
            hasEmoji: emojiRe.test(modal.textContent || ""),
            clipped,
            occluded,
          };
        })()`);
        assert.equal(check.hasBar, true, `${theme}: top 1-click host bar must be visible with 2+ hosts`);
        assert.equal(check.hasAdv, false, `${theme}: advanced options remain collapsed`);
        assert.ok(check.nbText.includes("家里的 Mac") && check.nbText.includes("NetBird"), `${theme}: remote pill must display NetBird badge (${check.nbText})`);
        assert.equal(check.nativeSelects, 0);
        assert.equal(check.hasEmoji, false);
        assert.deepEqual(check.clipped, []);
        assert.deepEqual(check.occluded, []);

        // 1-click switch to remote NetBird host without opening More Options -> prewarmed folder appears!
        await clickSel('[data-testid="create-space-host-pill-host-nb"]');
        await page.waitFor(`document.querySelector('[data-testid="create-space-host-pill-host-nb"]')?.getAttribute("aria-checked") === "true"`);
        await page.waitFor(`(document.querySelector('[data-testid="create-space-recent-list"]')?.textContent || "").includes("netbird-srv")`);

        // Type name and press Enter -> 0ms optimistic handoff closes modal immediately!
        await page.evalJson(`(() => {
          const input = document.querySelector('[data-tour="create-agent-modal"] input');
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          setter.call(input, "nb-instant");
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        })()`);
        await page.waitFor(`window.__b34.optimisticReqs.length === 1 && window.__b34.modalOpen === false`);
        const req = await page.evalJson(`window.__b34.optimisticReqs[0]`);
        assert.equal(req.hostId, "host-nb");
        assert.equal(req.spaceName, "nb-instant");
        assert.equal(req.launcher, "shell");

        // Verify pending remote link PortalTabPane UI renders sanitized host + NetBird transport hint.
        await page.evalJson(`mountPendingPortalTab()`);
        await page.waitFor(`Boolean(document.querySelector('[data-testid="portal-tab-pending"]'))`);
        const pendingSnap = await page.evalJson(`(() => {
          const el = document.querySelector('[data-testid="portal-tab-pending"]');
          const text = el?.textContent || "";
          return { text };
        })()`);
        assert.ok(pendingSnap.text.includes("家里的 Mac"));
        assert.ok(pendingSnap.text.includes("ops.pocket.example.com"));
        assert.ok(pendingSnap.text.includes("NetBird"));
        assert.equal(pendingSnap.text.includes("do-not-show"), false, "secret query string must never appear in pending tab UI");
      }
    },
  );
});
