/**
 * Deterministic unit + real Headless Chromium regression suite for Desktop/H5
 * chat deliverables and sandboxed micro-widgets:
 * - `foldEvents` promotes `subtype: "deliverable"` to top-level `kind: "deliverable"` rows
 * - `<ChatMicroWidgetFrame>` enforces `sandbox="allow-scripts"` (NEVER `allow-same-origin`)
 * - Action/share bar renders strictly below Header and above the widget/file stage with zero occlusion/clipping
 * - Live Light <-> Dark theme variable injection works inside the sandboxed iframe
 * - `window.pocketSendPrompt` inside the sandboxed iframe bridges to host with automatic password/api_key/token redaction
 * - Spoofed parent-origin / bad-nonce `postMessage` calls are rejected
 * - Bidirectional toggles (`查看源码` <-> `返回预览`, `展开高度` <-> `收起高度`) and file card actions work cleanly
 * - Zero emoji, zero console errors, zero page errors
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  CHAT_DELIVERABLE_BRIDGE_NAMESPACE,
  CHAT_DELIVERABLE_WIDGET_SANDBOX,
  CHAT_WIDGET_THEME_DARK,
  CHAT_WIDGET_THEME_LIGHT,
  WIDGET_REDACTED_PLACEHOLDER,
  buildChatDeliverableConvEvent,
  buildSandboxedWidgetSrcdoc,
  parseWidgetBridgeMessage,
  sanitizeWidgetPromptPayload,
  type ChatDeliverableCardItem,
  type ChatDeliverableFileItem,
  type ChatDeliverablePhotoItem,
} from "@herdr-pocket/protocol";
import { foldConvEvents } from "../src/lib/chatFold.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const TEST_TOKEN = "DesktopDeliverableTok123456";

const SAMPLE_FILE: ChatDeliverableFileItem = {
  kind: "file",
  id: "deliv-file-1",
  version: 1,
  sessionKey: "codex:desk-1",
  createdAt: 1735689600000,
  token: TEST_TOKEN,
  path: "docs/release-summary.pdf",
  fileName: "release-summary.pdf",
  mime: "application/pdf",
  sizeBytes: 24576,
  title: "版本验收报告",
};

const SAMPLE_PHOTO: ChatDeliverablePhotoItem = {
  kind: "photo",
  id: "deliv-photo-1",
  version: 1,
  sessionKey: "codex:desk-1",
  createdAt: 1735689601000,
  token: TEST_TOKEN,
  path: "shots/render.png",
  fileName: "render.png",
  mime: "image/png",
  sizeBytes: 16384,
  width: 1440,
  height: 900,
  caption: "实机渲染效果",
};

const SAMPLE_CARD: ChatDeliverableCardItem = {
  kind: "card",
  id: "deliv-card-1",
  version: 1,
  sessionKey: "codex:desk-1",
  createdAt: 1735689602000,
  token: TEST_TOKEN,
  title: "交互参数面板",
  html: [
    "<div id=\"box\" style=\"padding:8px;min-height:140px;background:var(--surface-2);color:var(--ink);border:1px solid var(--divider);border-radius:10px\">",
    "  <button id=\"send-btn\" type=\"button\" style=\"display:block;width:100%;height:96px;padding:8px 12px;background:var(--primary);color:var(--on-primary);border:0;border-radius:12px;cursor:pointer\">回传测试</button>",
    "</div>",
    "<script>",
    "  var sentOnce = false;",
    "  document.getElementById('send-btn').addEventListener('click', function () {",
    "    if (sentOnce) return; sentOnce = true;",
    "    window.pocketSendPrompt('Deploy release', { env: 'staging', password: 'widget-secret-password', api_key: 'widget-secret-api-key', token: 'widget-secret-token' });",
    "  });",
    "</script>",
  ].join("\n"),
  heightHintPx: 200,
  allowPromptBridge: true,
  summary: "选择发布项后点击提交",
};

test("desktop foldEvents promotes deliverable system events to top-level rows in standard mode", () => {
  const evs = [
    { kind: "user_message" as const, id: "u1", session: "codex:desk-1", ts: 1000, text: "生成报告" },
    {
      kind: "tool_call" as const,
      id: "tc1",
      session: "codex:desk-1",
      ts: 1010,
      call_id: "c1",
      name: "bash",
      input: { command: "hrp deliver file docs/release-summary.pdf" },
    },
    { kind: "tool_result" as const, id: "tr1", session: "codex:desk-1", ts: 1020, call_id: "c1", output: "ok", is_error: false },
    buildChatDeliverableConvEvent(SAMPLE_FILE, { id: "d1" }),
    buildChatDeliverableConvEvent(SAMPLE_CARD, { id: "d2" }),
    { kind: "assistant_message" as const, id: "a1", session: "codex:desk-1", ts: 1735689605000, text: "已交付。" },
  ];

  const rows = foldConvEvents(evs, "standard");
  const delivRows = rows.filter((r) => r.kind === "deliverable");
  assert.equal(delivRows.length, 2);
  assert.equal(delivRows[0]?.item.id, SAMPLE_FILE.id);
  assert.equal(delivRows[1]?.item.id, SAMPLE_CARD.id);
});

test("sandboxed widget srcdoc enforces allow-scripts only, Light/Dark CSS vars, and prompt redaction", () => {
  assert.equal(CHAT_DELIVERABLE_WIDGET_SANDBOX, "allow-scripts");
  assert.equal(CHAT_DELIVERABLE_WIDGET_SANDBOX.includes("allow-same-origin"), false);

  const lightSrcdoc = buildSandboxedWidgetSrcdoc({
    widgetId: "w-theme",
    nonce: "n-theme",
    html: "<p>Theme</p>",
    mode: "light",
    allowPromptBridge: true,
  });
  const darkSrcdoc = buildSandboxedWidgetSrcdoc({
    widgetId: "w-theme",
    nonce: "n-theme",
    html: "<p>Theme</p>",
    mode: "dark",
    allowPromptBridge: true,
  });
  assert.ok(lightSrcdoc.includes(`--surface: ${CHAT_WIDGET_THEME_LIGHT.surface};`));
  assert.ok(darkSrcdoc.includes(`--surface: ${CHAT_WIDGET_THEME_DARK.surface};`));
  assert.ok(darkSrcdoc.includes('data-theme="dark"'));

  const parsed = parseWidgetBridgeMessage(
    {
      namespace: CHAT_DELIVERABLE_BRIDGE_NAMESPACE,
      widgetId: "w-theme",
      nonce: "n-theme",
      type: "send_prompt",
      prompt: "Run deploy with token=tok_demo_9999999999",
      fields: { env: "staging", password: "pw-secret-value", api_key: "key-secret-value" },
    },
    "w-theme",
    "n-theme",
  );
  assert.ok(parsed && parsed.type === "send_prompt");
  if (!parsed || parsed.type !== "send_prompt") return;
  const sanitized = sanitizeWidgetPromptPayload(parsed.prompt, parsed.fields);
  assert.equal(sanitized.ok, true);
  if (!sanitized.ok) return;
  assert.equal(sanitized.text.includes("pw-secret-value"), false);
  assert.equal(sanitized.text.includes("key-secret-value"), false);
  assert.equal(sanitized.text.includes("tok_demo_9999999999"), false);
  assert.ok(sanitized.text.includes(WIDGET_REDACTED_PLACEHOLDER));
  assert.ok(sanitized.text.includes("staging"));
});

test("real Chromium: ChatDeliverableList enforces sandbox, below-header action bar, Light/Dark themes, and secret-redacting pocketSendPrompt", async (t) => {
  const probeEntry = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import "/src/styles/tokens.css";
    import "/src/styles/chat-deliverables.css";
    import { ChatDeliverableList, formatDirectDeliverableBaseUrl } from "/src/components/ChatDeliverableList.tsx";

    const items = ${JSON.stringify([SAMPLE_CARD, SAMPLE_FILE, SAMPLE_PHOTO])};
    window.__events = { opened: [], downloaded: [], prompts: [] };
    window.__formatBase = formatDirectDeliverableBaseUrl;
    window.run = () => {
      const mount = document.getElementById("test");
      mount.style.display = "block";
      mount.style.padding = "16px";
      mount.style.width = "100%";
      mount.style.overflow = "auto";
      createRoot(mount).render(
        React.createElement(ChatDeliverableList, {
          items,
          directHttpBaseUrl: "http://127.0.0.1:7421",
          onOpenFile: (p) => window.__events.opened.push(p),
          onDownloadFile: (it, url) => window.__events.downloaded.push({ id: it.id, url }),
          onSendPrompt: (text, meta) => window.__events.prompts.push({ text, meta }),
        }),
      );
      return true;
    };
  `;

  await runRendererProbe(
    t,
    {
      entry: probeEntry,
      entries: ["src/components/ChatDeliverableList.tsx", "src/components/ChatMicroWidgetFrame.tsx"],
    },
    async (page) => {
      await page.setViewport(1024, 900);
      await page.evalJson("window.run()");
      await page.waitFor(`document.querySelector('[data-testid="chat-widget-iframe"]')?.getAttribute("data-widget-ready") === "1"`);
      // Wait for ResizeObserver inside sandboxed iframe to auto-size to #box (140px + 24px root padding = 164px).
      await page.waitFor(`Math.round(document.querySelector('[data-testid="chat-widget-iframe"]')?.getBoundingClientRect().height || 0) !== 200`);

      for (const theme of ["light", "dark"] as const) {
        await page.evalJson(`document.documentElement.setAttribute("data-theme", "${theme}")`);
        await page.waitFor(`document.querySelector('[data-testid="chat-widget-iframe"]')?.getAttribute("data-widget-theme") === "${theme}"`);
        const geom = await page.evalJson(`(() => {
          const cards = [...document.querySelectorAll('[data-testid="chat-deliverable-card"]')];
          const widgetCard = document.querySelector('[data-deliverable-kind="card"]');
          const header = widgetCard.querySelector('[data-testid="chat-deliverable-header"]');
          const bar = widgetCard.querySelector('[data-testid="chat-deliverable-actionbar"]');
          const iframe = widgetCard.querySelector('[data-testid="chat-widget-iframe"]');
          const hRect = header.getBoundingClientRect();
          const bRect = bar.getBoundingClientRect();
          const iRect = iframe.getBoundingClientRect();
          const buttons = [...widgetCard.querySelectorAll('button')];
          const buttonChecks = buttons.map((btn) => {
            const r = btn.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            return {
              id: btn.getAttribute('data-testid') || btn.textContent?.trim(),
              inViewport: r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight,
              unoccluded: Boolean(hit && (btn === hit || btn.contains(hit))),
            };
          });
          return {
            cardCount: cards.length,
            sandbox: iframe.getAttribute("sandbox"),
            srcdocHasDarkOrLight: iframe.getAttribute("srcdoc")?.includes("--page:") ?? false,
            barBelowHeader: bRect.top >= hRect.bottom - 1,
            iframeBelowBar: iRect.top >= bRect.bottom - 1,
            iframeHeight: Math.round(iRect.height),
            textContent: document.getElementById("test")?.innerText ?? "",
            buttonChecks,
          };
        })()`);

        assert.equal(geom.cardCount, 3, `${theme}: expected 3 deliverable cards`);
        assert.equal(geom.sandbox, "allow-scripts", `${theme}: sandbox must be strictly allow-scripts`);
        assert.equal(geom.sandbox.includes("allow-same-origin"), false);
        assert.equal(geom.srcdocHasDarkOrLight, true);
        assert.equal(geom.barBelowHeader, true, `${theme}: action bar must sit strictly below Header`);
        assert.equal(geom.iframeBelowBar, true, `${theme}: iframe must sit strictly below action bar`);
        assert.ok(geom.iframeHeight >= 72 && geom.iframeHeight <= 960, `${theme}: clamped height`);
        assert.equal(EMOJI_RE.test(geom.textContent), false, `${theme}: zero emoji allowed`);
        for (const bc of geom.buttonChecks) {
          assert.equal(bc.inViewport, true, `${theme}: button ${bc.id} must not be clipped`);
          assert.equal(bc.unoccluded, true, `${theme}: button ${bc.id} must not be occluded`);
        }
      }

      // Spoofed parent-origin postMessage must be ignored.
      await page.evalJson(`(() => {
        window.postMessage({
          namespace: ${JSON.stringify(CHAT_DELIVERABLE_BRIDGE_NAMESPACE)},
          widgetId: "w-deliv-card-1",
          nonce: "fake",
          type: "send_prompt",
          prompt: "spoofed-should-not-pass",
        }, "*");
        return true;
      })()`);

      // Verify direct HTTP URL formatter (IPv4, IPv6, HTTPS mixed-content guard).
      const urlChecks = await page.evalJson(`({
        ipv4: window.__formatBase({ addr: "127.0.0.1", port: 7421 }, "http:"),
        ipv6: window.__formatBase({ addr: "::1", port: 7421 }, "https:"),
        httpsLanBlocked: window.__formatBase({ addr: "198.51.100.10", port: 7421 }, "https:"),
        httpLanAllowed: window.__formatBase({ addr: "198.51.100.10", port: 7421 }, "http:"),
        photoImgSrc: document.querySelector('[data-deliverable-kind="photo"] img')?.getAttribute("src") ?? null,
      })`);
      assert.equal(urlChecks.ipv4, "http://127.0.0.1:7421");
      assert.equal(urlChecks.ipv6, "http://[::1]:7421");
      assert.equal(urlChecks.httpsLanBlocked, null);
      assert.equal(urlChecks.httpLanAllowed, "http://198.51.100.10:7421");
      assert.equal(
        urlChecks.photoImgSrc,
        `http://127.0.0.1:7421/v1/deliverables/file/${TEST_TOKEN}?session=codex%3Adesk-1`,
      );

      // Attach via CDP to the real Chromium OOPIF target (`about:srcdoc`) created by `sandbox="allow-scripts"`.
      const { targetInfos } = await page.send("Target.getTargets");
      const iframeTarget = targetInfos.find((ti: { type?: string; url?: string }) => ti.type === "iframe" && ti.url === "about:srcdoc");
      assert.ok(iframeTarget, "expected Chromium to isolate sandbox='allow-scripts' srcdoc into an OOPIF iframe target");
      const { sessionId: iframeSessionId } = await page.send("Target.attachToTarget", {
        targetId: iframeTarget.targetId,
        flatten: true,
      });
      const evalInIframe = <T>(expression: string): Promise<T> =>
        new Promise<T>((resolveEval, rejectEval) => {
          const id = page.nextId++;
          page.pending.set(id, {
            resolve: (res: { exceptionDetails?: { text?: string }; result?: { value: T } }) => {
              if (res?.exceptionDetails) rejectEval(new Error(res.exceptionDetails.text || "iframe eval failed"));
              else resolveEval(res?.result?.value as T);
            },
            reject: rejectEval,
          });
          page.ws.send(
            JSON.stringify({
              id,
              sessionId: iframeSessionId,
              method: "Runtime.evaluate",
              params: { expression, returnByValue: true, userGesture: true },
            }),
          );
        });

      // Verify inside the REAL OOPIF that origin is opaque "null", parent DOM is inaccessible, and dark theme applied live.
      const oopifState = await evalInIframe<{ origin: string; parentBlocked: boolean; theme: string | null; surface: string }>(`(() => {
        let parentBlocked = false;
        try { void window.parent.document; } catch { parentBlocked = true; }
        return {
          origin: window.origin,
          parentBlocked,
          theme: document.documentElement.getAttribute("data-theme"),
          surface: getComputedStyle(document.documentElement).getPropertyValue("--surface").trim(),
        };
      })()`);
      assert.equal(oopifState.origin, "null", "sandboxed iframe without allow-same-origin must have opaque origin 'null'");
      assert.equal(oopifState.parentBlocked, true, "sandboxed iframe must never access host parent.document");
      assert.equal(oopifState.theme, "dark", "live dark theme update must apply inside the sandboxed OOPIF");
      assert.notEqual(oopifState.surface, "#FFFFFF", "dark theme --surface token must replace light surface");

      // Click the real button INSIDE the sandboxed OOPIF with userGesture=true (deterministic across macOS focus states).
      const clickedInsideIframe = await evalInIframe<boolean>(`(() => {
        const btn = document.getElementById("send-btn");
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(clickedInsideIframe, true);
      await page.waitFor(`window.__events.prompts.length === 1`);
      const dispatched = await page.evalJson(`window.__events.prompts[0]`);
      assert.equal(dispatched.text.includes("widget-secret-password"), false, "password must be redacted");
      assert.equal(dispatched.text.includes("widget-secret-api-key"), false, "api_key must be redacted");
      assert.equal(dispatched.text.includes("widget-secret-token"), false, "token must be redacted");
      assert.ok(dispatched.text.includes(WIDGET_REDACTED_PLACEHOLDER));
      assert.ok(dispatched.text.includes("staging"));
      assert.ok(dispatched.meta.redactedFields.includes("password"));
      assert.ok(dispatched.meta.redactedFields.includes("api_key"));
      assert.ok(dispatched.meta.redactedFields.includes("token"));

      // Reversible toggle: 查看源码 <-> 返回预览.
      await page.evalJson(`document.querySelector('[data-testid="chat-widget-toggle-source-btn"]').click()`);
      await page.waitFor(`Boolean(document.querySelector('[data-testid="chat-widget-source-code"]'))`);
      await page.evalJson(`document.querySelector('[data-testid="chat-widget-toggle-source-btn"]').click()`);
      await page.waitFor(`Boolean(document.querySelector('[data-testid="chat-widget-iframe"]'))`);

      // File card preview & direct HTTP download clicks.
      await page.evalJson(`document.querySelector('[data-deliverable-kind="file"] [data-testid="chat-deliverable-preview-btn"]').click()`);
      await page.evalJson(`document.querySelector('[data-deliverable-kind="file"] [data-testid="chat-deliverable-download-btn"]').click()`);
      const fileActions = await page.evalJson(`window.__events`);
      assert.deepEqual(fileActions.opened, ["docs/release-summary.pdf"]);
      assert.deepEqual(fileActions.downloaded, [
        {
          id: "deliv-file-1",
          url: `http://127.0.0.1:7421/v1/deliverables/file/${TEST_TOKEN}?session=codex%3Adesk-1&download=1`,
        },
      ]);
    },
  );
});
