import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantConnectorConfig } from "@herdr-pocket/protocol";
import { SocialProvisioner, pinHttpsHost } from "../src/assistant/socialProvision.ts";

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("pinHttpsHost enforces strict HTTPS and exact/subdomain host allowlists", () => {
  assert.equal(pinHttpsHost("https://work.weixin.qq.com/ai/qc/a", ["work.weixin.qq.com"]), "https://work.weixin.qq.com/ai/qc/a");
  assert.equal(pinHttpsHost("http://work.weixin.qq.com/ai/qc/a", ["work.weixin.qq.com"]), undefined);
  assert.equal(pinHttpsHost("https://evil-work.weixin.qq.com/x", ["work.weixin.qq.com"]), undefined);
  assert.equal(pinHttpsHost("https://accounts.feishu.cn/a", ["feishu.cn"], { allowSubdomains: true }), "https://accounts.feishu.cn/a");
  assert.equal(pinHttpsHost("https://evilfeishu.cn/a", ["feishu.cn"], { allowSubdomains: true }), undefined);
  assert.equal(pinHttpsHost("https://user:pass@accounts.feishu.cn/a", ["feishu.cn"], { allowSubdomains: true }), undefined);
});

test("SocialProvisioner completes WeChat, Feishu (with Lark switch), WeCom, and DingTalk QR flows without leaking secrets", async () => {
  const saved: AssistantConnectorConfig[] = [];
  const makeOnConnected = () => async (payload: Parameters<ConstructorParameters<typeof SocialProvisioner>[0]["onConnected"]>[0]) => {
    const c: AssistantConnectorConfig = {
      id: `conn_${saved.length + 1}`,
      kind: payload.kind,
      role: "im",
      label: payload.label,
      enabled: true,
      endpoint: payload.endpoint,
      accountHint: payload.accountHint,
      note: payload.note,
    };
    saved.push(c);
    return c;
  };

  // 1. WeChat scan -> scanned -> confirmed
  {
    let polls = 0;
    const prov = new SocialProvisioner({
      onConnected: makeOnConnected(),
      pollIntervalOverrideMs: 2,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes("get_bot_qrcode")) {
          return jsonResponse({ qrcode: "wx_qr_1", qrcode_img_content: "https://weixin.qq.com/x/demo_qr" });
        }
        polls++;
        if (polls === 1) return jsonResponse({ status: "scaned" });
        return jsonResponse({
          status: "confirmed",
          baseurl: "https://ilinkai.weixin.qq.com/",
          ilink_user_id: "wx_owner_01",
          bot_token: "SUPER_SECRET_WX_TOKEN",
        });
      },
    });
    const begun = prov.begin("wechat", "owner");
    let view = prov.poll(begun.id)!;
    for (let i = 0; i < 40 && view.status !== "connected"; i++) {
      await new Promise((r) => setTimeout(r, 10));
      view = prov.poll(begun.id)!;
    }
    assert.equal(view.status, "connected");
    assert.equal(view.connectorLabel, "微信");
    assert.doesNotMatch(JSON.stringify(view), /SUPER_SECRET_WX_TOKEN/);
    prov.close();
  }

  // 2. Feishu scan with Lark domain switch + secret redaction
  {
    let polls = 0;
    const seenUrls: string[] = [];
    const prov = new SocialProvisioner({
      onConnected: makeOnConnected(),
      pollIntervalOverrideMs: 2,
      fetchImpl: async (input, init) => {
        const u = String(input);
        seenUrls.push(u);
        const body = String(init?.body ?? "");
        if (body.includes("action=begin")) {
          return jsonResponse({
            device_code: "dc_fs_1",
            verification_uri_complete: "https://accounts.feishu.cn/oauth/verify?code=123",
            expire_in: 300,
            interval: 1,
          });
        }
        polls++;
        if (polls === 1) {
          return jsonResponse({ error: "authorization_pending", user_info: { tenant_brand: "lark" } });
        }
        return jsonResponse({
          client_id: "cli_lark_99",
          client_secret: "SUPER_SECRET_FEISHU",
          user_info: { tenant_brand: "lark", open_id: "ou_1" },
        });
      },
    });
    const begun = prov.begin("feishu", "owner");
    let view = prov.poll(begun.id)!;
    for (let i = 0; i < 40 && view.status !== "connected"; i++) {
      await new Promise((r) => setTimeout(r, 10));
      view = prov.poll(begun.id)!;
    }
    assert.equal(view.status, "connected");
    assert.equal(view.connectorLabel, "Lark");
    assert.ok(seenUrls.some((u) => u.startsWith("https://accounts.larksuite.com/")));
    assert.doesNotMatch(JSON.stringify(view), /SUPER_SECRET_FEISHU/);
    prov.close();
  }

  // 3. WeCom + DingTalk
  for (const platform of ["wecom", "dingtalk"] as const) {
    const prov = new SocialProvisioner({
      onConnected: makeOnConnected(),
      pollIntervalOverrideMs: 2,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes("ai/qc/generate")) {
          return jsonResponse({ data: { scode: "sc_1", auth_url: "https://work.weixin.qq.com/ai/qc/scan?s=1" } });
        }
        if (u.includes("ai/qc/query_result")) {
          return jsonResponse({ data: { status: "success", bot_info: { botid: "wc_bot_1", secret: "SECRET_WC" } } });
        }
        if (u.includes("registration/init")) return jsonResponse({ nonce: "n_1" });
        if (u.includes("registration/begin")) {
          return jsonResponse({
            device_code: "dd_1",
            verification_uri_complete: "https://login.dingtalk.com/qr?c=1",
            expires_in: 300,
            interval: 1,
          });
        }
        return jsonResponse({ status: "SUCCESS", client_id: "dd_client_1", client_secret: "SECRET_DD" });
      },
    });
    const begun = prov.begin(platform, "owner");
    let view = prov.poll(begun.id)!;
    for (let i = 0; i < 40 && view.status !== "connected"; i++) {
      await new Promise((r) => setTimeout(r, 10));
      view = prov.poll(begun.id)!;
    }
    assert.equal(view.status, "connected");
    assert.doesNotMatch(JSON.stringify(view), /SECRET_WC|SECRET_DD/);
    prov.close();
  }

  assert.equal(saved.length, 4);
});

test("SocialProvisioner rejects untrusted QR URLs and supports cancellation", async () => {
  const prov = new SocialProvisioner({
    onConnected: async () => {
      throw new Error("should not connect");
    },
    pollIntervalOverrideMs: 5,
    fetchImpl: async () => jsonResponse({ data: { scode: "sc_bad", auth_url: "https://evil.example.com/phish" } }),
  });
  const begun = prov.begin("wecom");
  let view = prov.poll(begun.id)!;
  for (let i = 0; i < 30 && view.status === "starting"; i++) {
    await new Promise((r) => setTimeout(r, 10));
    view = prov.poll(begun.id)!;
  }
  assert.equal(view.status, "failed");
  assert.equal(view.qrUrl, undefined);

  const slowProv = new SocialProvisioner({
    onConnected: async () => {
      throw new Error("should not connect");
    },
    pollIntervalOverrideMs: 50,
    fetchImpl: async (input) => {
      const u = String(input);
      if (u.includes("ai/qc/generate")) {
        return jsonResponse({ data: { scode: "sc_2", auth_url: "https://work.weixin.qq.com/ai/qc/scan?s=2" } });
      }
      return jsonResponse({ data: { status: "waiting" } });
    },
  });
  const a = slowProv.begin("wecom");
  const cancelled = slowProv.cancel(a.id);
  assert.equal(cancelled?.status, "cancelled");
  slowProv.close();
});
