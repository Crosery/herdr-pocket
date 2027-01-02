/**
 * Real Headless Chromium E2E test for Feishu Bot Initialization Policy UX
 * and Non-Locking Social Phone Manual Reply UX (Light + Dark, zero clipping/occlusion):
 *
 * 1. `<FeishuBotBindingCard>` unbound state exposes upfront "群聊响应策略" (defaulting to
 *    `work_group_oncall` — 群聊 @ 响应) and "允许其他同事私聊（安全隔离回复）" switch,
 *    passes both fields directly to `POST /v1/assistant/feishu/provision/begin`, and persists
 *    them on the bound card (`feishu-bot-peer-dm-switch`).
 * 2. `<AssistantPhoneSurface>` manual reply defaults `takeOver: false` (no silent lockout)
 *    with an explicit unchecked `PocketCheckbox` ("发送并接管对话") that sends `takeOver: true`
 *    only when the user intentionally opts in.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const EMOJI_RE = /\p{Extended_Pictographic}/u;

test("real Chromium (Light + Dark): FeishuBotBindingCard upfront init policy + AssistantPhoneSurface non-locking manual reply", async (t) => {
  const probeEntry = String.raw`
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import "/src/styles/tokens.css";
    import "/src/styles/app.css";
    import "/src/styles/feishu-bot-binding.css";
    import "/src/styles/assistant-phone.css";
    import "/src/styles/radio-tokens.css";
    import "/src/styles/radio-phone.css";
    import "/src/styles/radio-pages.css";
    import { ToastProvider } from "/src/components/PocketUI.tsx";
    import { FeishuBotBindingCard } from "/src/components/FeishuBotBindingCard.tsx";
    import { AssistantPhoneSurface } from "/src/components/AssistantPhoneSurface.tsx";
    import { assistantPhoneStore as phone, computeAssistantPhoneLayout, deriveLivePhoneThreadsFromItems } from "/src/lib/assistantPhoneState.ts";
    import { phoneSyncStore as sync } from "/src/lib/phoneSyncState.ts";
    import { settingsStore as settings } from "/src/lib/store.ts";
    import { assistantStore } from "/src/lib/assistant.ts";
    import { startRelayLink, stopRelayLink } from "/src/lib/relay.ts";

    const server = "https://pocket.example.com";
    const assistant = { id: "main", name: "小羊", generationUid: "gen_1", connectedChannels: ["feishu"] };
    const account = {
      id: "fb_1", bindingId: "fb_1", connectorId: "conn_1", assistantId: "main",
      channel: "feishu", channelLabel: "飞书", displayName: "小羊", enabled: true, liveState: "connected",
    };
    const items = [{
      id: "rec_1", text: "同事：请问进度？",
      origin: { channel: "feishu", channelLabel: "飞书", connectorId: "conn_1", sender: "产品研发群", threadId: "oc_1", chatType: "group" },
    }];
    const [mirror] = deriveLivePhoneThreadsFromItems(items, "main", "小羊");
    const thread = { ...mirror, bindingId: "fb_1", roomId: "oc_1", takenOver: false };

    window.__provisionBodies = [];
    window.__replyBodies = [];
    window.WebSocket = class { static OPEN = 1; close() {} };
    window.fetch = async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (u.includes("/v1/assistant/social-phone/state")) {
        return Response.json({
          ok: true,
          assistants: [assistant],
          accounts: [account],
          threads: phone.get().threads.length ? phone.get().threads : [thread],
          approvals: [],
        });
      }
      if (u.endsWith("/v1/assistant/feishu/provision/begin")) {
        window.__provisionBodies.push(body);
        return Response.json({
          ok: true,
          attempt: {
            id: "sp_live_1", platform: "feishu", status: "pending",
            qrUrl: "https://open.feishu.cn/page/launcher?attempt=sp_live_1",
            instruction: "请扫码确认", statusText: "等待扫码…",
            createdAt: Date.now(), expiresAt: Date.now() + 300_000,
            targetKind: "main",
          },
        });
      }
      if (u.endsWith("/reply")) {
        window.__replyBodies.push(body);
        const takeOver = body?.takeOver !== false;
        const cur = phone.get().threads[0] || thread;
        return Response.json({
          ok: true,
          deliveryState: "sent",
          thread: { ...cur, takenOver: takeOver, status: takeOver ? "taken_over" : "replied" },
        });
      }
      return Response.json({ ok: true, bindings: [], roomPolicies: [] });
    };

    settings.set({ server, deviceId: "dev_1", notifications: false });
    assistantStore.set({ items, settings: { ...assistantStore.get().settings, teaHouseEnabled: false } });
    startRelayLink(server, "tok_test");

    let root;
    window.run = () => {
      const mount = document.getElementById("test");
      mount.style.padding = "16px";
      mount.style.width = "760px";
      mount.style.height = "100vh";
      mount.style.overflow = "auto";
      root = createRoot(mount);
      flushSync(() => {
        phone.set({
          open: true, serverBacked: true, activeAssistantId: "main", activeThreadId: thread.id,
          assistants: [assistant], accounts: [account], threads: [thread],
        });
        sync.set({ phase: "ready", reason: "" });
        root.render(
          React.createElement(
            ToastProvider,
            null,
            React.createElement(
              "div",
              { style: { width: "100%" } },
              React.createElement(FeishuBotBindingCard, {
                targetKind: "main",
                assistantName: "小羊",
                initialBinding: null,
                apiOptions: { serverOverride: server, tokenOverride: "tok_test", demoMode: false, fetchImpl: window.fetch },
              }),
            ),
            React.createElement(AssistantPhoneSurface, {
              layout: computeAssistantPhoneLayout(1280, 0, true),
            }),
          ),
        );
      });
      return true;
    };
    window.editDraft = (val) => {
      const input = document.querySelector('[data-testid="assistant-phone-reply-input"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, val);
      flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
    };
    window.finish = () => { root?.unmount(); stopRelayLink(); };
  `;

  await runRendererProbe(
    t,
    {
      entry: probeEntry,
      entries: [
        "src/components/FeishuBotBindingCard.tsx",
        "src/components/AssistantPhoneSurface.tsx",
        "src/components/AssistantPhoneThreadPane.tsx",
      ],
    },
    async (page) => {
      await page.setViewport(1280, 820);
      await page.evalJson("window.run()");
      await page.waitFor(`Boolean(document.querySelector('[data-testid="feishu-bot-init-policy"]'))`);

      for (const theme of ["light", "dark"] as const) {
        await page.evalJson(`document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)})`);
        const checks = await page.evalJson<
          Array<{ id: string; found: boolean; rect: { l: number; r: number; t: number; b: number; w: number; h: number } | null; inViewport: boolean; unoccluded: boolean }>
        >(`(() => {
          const sels = [
            '[data-testid="feishu-bot-init-peer-dm-switch"]',
            '[data-testid="feishu-bot-provision-btn"]',
            '[data-testid="assistant-phone-takeover-checkbox"]',
            '[data-testid="assistant-phone-reply-input"]',
            '[data-testid="assistant-phone-reply-send"]',
          ];
          return sels.map((s) => {
            const el = document.querySelector(s);
            if (!el) return { id: s, found: false, rect: null, inViewport: false, unoccluded: false };
            const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return {
              id: s,
              found: true,
              rect: { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) },
              inViewport: r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight,
              unoccluded: Boolean(hit && (el === hit || el.contains(hit))),
            };
          });
        })()`);
        for (const c of checks) {
          if (!c.found) {
            const diag = await page.evalJson(`({
              shell: document.querySelector('[data-testid="assistant-phone-shell"]')?.getAttribute('data-route'),
              threadView: Boolean(document.querySelector('[data-testid="assistant-phone-thread-view"]')),
              readonly: document.querySelector('[data-testid="assistant-phone-reply-readonly"]')?.textContent || null,
              hasInput: Boolean(document.querySelector('[data-testid="assistant-phone-reply-input"]')),
              hasOpt: Boolean(document.querySelector('[data-testid="assistant-phone-takeover-opt"]')),
            })`);
            assert.fail(`${theme}: missing ${c.id}; diag=${JSON.stringify(diag)}`);
          }
          assert.equal(c.inViewport, true, `${theme}: ${c.id} must not clip (got ${JSON.stringify(c)})`);
          assert.equal(c.unoccluded, true, `${theme}: ${c.id} must not be occluded (got ${JSON.stringify(c)})`);
        }
        const text = await page.evalJson<string>(`document.getElementById("test")?.innerText || ""`);
        assert.equal(EMOJI_RE.test(text), false, `${theme}: zero emoji allowed`);
        assert.equal(await page.evalJson<number>(`document.querySelectorAll('select, input[type="checkbox"]').length`), 0, `${theme}: zero native select/checkbox allowed`);
      }

      // 1. Toggle upfront allowPeerDm switch ON and click provision -> payload must send scenario="work_group_oncall" & allowPeerDm=true
      await page.evalJson(`document.querySelector('[data-testid="feishu-bot-init-peer-dm-switch"]').click()`);
      await page.evalJson(`document.querySelector('[data-testid="feishu-bot-provision-btn"]').click()`);
      await page.waitFor(`window.__provisionBodies.length === 1`);
      const prov = await page.evalJson<Array<{ scenario?: string; allowPeerDm?: boolean }>>(`window.__provisionBodies`);
      assert.equal(prov[0]!.scenario, "work_group_oncall");
      assert.equal(prov[0]!.allowPeerDm, true);

      // 2. Send one-off manual reply with takeover checkbox UNCHECKED -> sends takeOver: false & thread stays NOT takenOver
      await page.evalJson(`window.editDraft("我先补一句")`);
      await page.evalJson(`document.querySelector('[data-testid="assistant-phone-reply-send"]').click()`);
      await page.waitFor(`window.__replyBodies.length === 1`);
      const firstReply = await page.evalJson<Array<{ text?: string; takeOver?: boolean }>>(`window.__replyBodies`);
      assert.equal(firstReply[0]!.text, "我先补一句");
      assert.equal(firstReply[0]!.takeOver, false);
      assert.equal(await page.evalJson<boolean>(`Boolean(document.querySelector('[data-testid="assistant-phone-takeover"]'))`), false);

      // 3. Explicitly check "发送并接管对话" and send -> sends takeOver: true & shows takeover banner
      await page.evalJson(`document.querySelector('[data-testid="assistant-phone-takeover-checkbox"]').click()`);
      await page.evalJson(`window.editDraft("这段我接管")`);
      await page.evalJson(`document.querySelector('[data-testid="assistant-phone-reply-send"]').click()`);
      await page.waitFor(`window.__replyBodies.length === 2`);
      const secondReply = await page.evalJson<Array<{ text?: string; takeOver?: boolean }>>(`window.__replyBodies`);
      assert.equal(secondReply[1]!.takeOver, true);
      await page.waitFor(`Boolean(document.querySelector('[data-testid="assistant-phone-takeover"]'))`);

      await page.evalJson("window.finish()");
    },
  );
});
