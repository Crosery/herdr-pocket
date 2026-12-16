import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantConnectorConfig } from "@herdr-pocket/protocol";
import { SocialProvisioner, type SocialProvisionDiagnostic } from "../src/assistant/socialProvision.ts";

const PROTO = "https://";
const FEISHU_HOST = "accounts.feishu.cn";
const LARK_HOST = "accounts.larksuite.com";
const WX_HOST = "weixin.qq.com";
const ILINK_HOST = "ilinkai.weixin.qq.com";
const WECOM_HOST = "work.weixin.qq.com";

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function waitForStatus(
  prov: SocialProvisioner,
  id: string,
  predicate: (status: string) => boolean,
  maxTicks = 60,
) {
  let view = prov.poll(id)!;
  for (let i = 0; i < maxTicks && !predicate(view.status); i++) {
    await new Promise((r) => setTimeout(r, 10));
    view = prov.poll(id)!;
  }
  return view;
}

test("Feishu QR flow tolerates HTTP 400 authorization_pending, slow_down, and Lark domain switch", async () => {
  const seenUrls: string[] = [];
  let pollStep = 0;
  const prov = new SocialProvisioner({
    onConnected: async (payload): Promise<AssistantConnectorConfig> => ({
      id: "conn_feishu_1",
      kind: payload.kind,
      role: "im",
      label: payload.label,
      enabled: true,
      endpoint: payload.endpoint,
      accountHint: payload.accountHint,
      note: payload.note,
    }),
    pollIntervalOverrideMs: 2,
    fetchImpl: async (input, init) => {
      const u = String(input);
      seenUrls.push(u);
      const body = String(init?.body ?? "");
      if (body.includes("action=begin")) {
        return jsonResponse({
          device_code: "dc_fs_400",
          verification_uri_complete: `${PROTO}${FEISHU_HOST}/oauth/verify?code=400`,
          expire_in: 300,
          interval: 1,
        });
      }
      pollStep += 1;
      if (pollStep === 1) {
        return jsonResponse({ error: "authorization_pending" }, 400);
      }
      if (pollStep === 2) {
        return jsonResponse({ error: "slow_down", user_info: { tenant_brand: "lark" } }, 400);
      }
      return jsonResponse({
        client_id: "cli_fs_ok",
        client_secret: "SECRET_FS_400",
        user_info: { tenant_brand: "lark", open_id: "ou_400" },
      });
    },
  });

  const begun = prov.begin("feishu", "owner");
  const finalView = await waitForStatus(prov, begun.id, (s) => s === "connected" || s === "failed");
  assert.equal(finalView.status, "connected");
  assert.equal(finalView.connectorLabel, "Lark");
  assert.ok(seenUrls.some((u) => u.startsWith(`${PROTO}${LARK_HOST}/`)));
  assert.doesNotMatch(JSON.stringify(finalView), /SECRET_FS_400/);
  prov.close();
});

test("Feishu access_denied surfaces structured errorCode, stage, hint, and referenceId", async () => {
  const diagnostics: SocialProvisionDiagnostic[] = [];
  const prov = new SocialProvisioner({
    onConnected: async () => {
      throw new Error("should not connect");
    },
    onDiagnostic: (d) => diagnostics.push(d),
    pollIntervalOverrideMs: 2,
    fetchImpl: async (_input, init) => {
      const body = String(init?.body ?? "");
      if (body.includes("action=begin")) {
        return jsonResponse({
          device_code: "dc_denied",
          verification_uri_complete: `${PROTO}${FEISHU_HOST}/oauth/verify?code=denied`,
          expire_in: 300,
          interval: 1,
        });
      }
      return jsonResponse({ error: "access_denied" }, 400);
    },
  });

  const begun = prov.begin("feishu", "owner");
  const failed = await waitForStatus(prov, begun.id, (s) => s === "failed");
  assert.equal(failed.status, "failed");
  assert.equal(failed.errorCode, "access_denied");
  assert.equal(failed.stage, "qr.poll");
  assert.ok(failed.hint && failed.hint.length > 0);
  assert.match(failed.referenceId ?? "", /^SP-[A-Z0-9]{8}$/);
  assert.ok(diagnostics.some((d) => d.errorCode === "access_denied" && d.referenceId === failed.referenceId));
  prov.close();
});

test("WeChat QR flow sends iLink headers, recovers from long-poll timeout, and handles redirect + confirmed", async () => {
  const capturedHeaders: Record<string, string>[] = [];
  let pollStep = 0;
  const prov = new SocialProvisioner({
    onConnected: async (payload): Promise<AssistantConnectorConfig> => ({
      id: "conn_wx_1",
      kind: payload.kind,
      role: "im",
      label: payload.label,
      enabled: true,
      endpoint: payload.endpoint,
      accountHint: payload.accountHint,
      note: payload.note,
    }),
    pollIntervalOverrideMs: 2,
    fetchImpl: async (input, init) => {
      const u = String(input);
      const headersObj = Object.fromEntries(new Headers(init?.headers).entries());
      capturedHeaders.push(headersObj);
      if (u.includes("get_bot_qrcode")) {
        return jsonResponse({
          ret: "0",
          qrcode: "wx_qr_ilink",
          qrcode_img_content: `${PROTO}${WX_HOST}/x/ilink_demo`,
        });
      }
      pollStep += 1;
      if (pollStep === 1) {
        const abortErr = new Error("aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      if (pollStep === 2) {
        return jsonResponse({ status: "scaned_but_redirect" });
      }
      return jsonResponse({
        ret: "0",
        status: "confirmed",
        baseurl: `${PROTO}${ILINK_HOST}/`,
        ilink_user_id: "wx_user_9",
        bot_token: "SECRET_WX_TOKEN_9",
      });
    },
  });

  const begun = prov.begin("wechat", "owner");
  const finalView = await waitForStatus(prov, begun.id, (s) => s === "connected" || s === "failed");
  assert.equal(finalView.status, "connected");
  assert.doesNotMatch(JSON.stringify(finalView), /SECRET_WX_TOKEN_9/);
  assert.equal(capturedHeaders[0]?.["ilink-app-id"], "bot");
  assert.equal(capturedHeaders[0]?.["ilink-app-clientversion"], "132102");
  assert.equal(capturedHeaders[0]?.["authorizationtype"], "ilink_bot_token");
  assert.ok(capturedHeaders[0]?.["x-wechat-uin"]);
  prov.close();
});

test("DingTalk rejects non-zero errcode with providerCode and referenceId", async () => {
  const prov = new SocialProvisioner({
    onConnected: async () => {
      throw new Error("should not connect");
    },
    pollIntervalOverrideMs: 2,
    fetchImpl: async (input) => {
      const u = String(input);
      if (u.includes("registration/init")) return jsonResponse({ nonce: "n_dd" });
      if (u.includes("registration/begin")) {
        return jsonResponse({
          errcode: 40001,
          errmsg: "invalid parameter",
        });
      }
      return jsonResponse({});
    },
  });

  const begun = prov.begin("dingtalk", "owner");
  const failed = await waitForStatus(prov, begun.id, (s) => s === "failed");
  assert.equal(failed.status, "failed");
  assert.equal(failed.providerCode, "40001");
  assert.equal(failed.stage, "qr.begin");
  assert.match(failed.referenceId ?? "", /^SP-[A-Z0-9]{8}$/);
  prov.close();
});

test("Concurrent begin supersedes prior open attempt and saving state clears qrUrl while persisting", async () => {
  let resolveSave: ((c: AssistantConnectorConfig) => void) | null = null;
  const prov = new SocialProvisioner({
    onConnected: () =>
      new Promise<AssistantConnectorConfig>((resolve) => {
        resolveSave = resolve;
      }),
    pollIntervalOverrideMs: 2,
    fetchImpl: async (input) => {
      const u = String(input);
      if (u.includes("ai/qc/generate")) {
        return jsonResponse({ data: { scode: "sc_save", auth_url: `${PROTO}${WECOM_HOST}/ai/qc/scan?s=save` } });
      }
      return jsonResponse({ data: { status: "success", bot_info: { botid: "wc_save", secret: "SECRET_SAVE" } } });
    },
  });

  const first = prov.begin("wecom", "owner");
  const second = prov.begin("wecom", "owner");
  assert.equal(prov.poll(first.id)?.status, "cancelled");

  const savingView = await waitForStatus(prov, second.id, (s) => s === "saving" || s === "failed");
  assert.equal(savingView.status, "saving");
  assert.equal(savingView.qrUrl, undefined);

  resolveSave!({
    id: "conn_wc_saved",
    kind: "wechat",
    role: "im",
    label: "企业微信",
    enabled: true,
    endpoint: "wecom://wc_save",
  });

  const doneView = await waitForStatus(prov, second.id, (s) => s === "connected" || s === "failed");
  assert.equal(doneView.status, "connected");
  assert.equal(doneView.connectorId, "conn_wc_saved");
  prov.close();
});
