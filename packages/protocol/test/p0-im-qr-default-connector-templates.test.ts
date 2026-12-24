/**
 * Permanent P0 Protocol Contract Suite:
 * - All 5 IM templates (`feishu`, `wecom`, `dingtalk`, `qq`, `wechat`) default to `quickAuthMode: "qr"`
 *   with `qrPlatform` metadata and intact manual fallback `fields`.
 * - Feishu template exposes `authScopesMode: "read_only"` and `supportsUserOAuth: true`.
 * - Strict official HTTPS host pinning for `qrUrl` and sanitization of `authScopesMode` & `provisionAttemptId`.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CONNECTOR_AUTH_SCOPES_MODES,
  CONNECTOR_QR_IM_KINDS,
  CONNECTOR_SETUP_TEMPLATES,
  FEISHU_USER_OAUTH_STATUSES,
  getConnectorSetupTemplate,
  resolveConnectorQrPlatform,
  sanitizeConnectorAuthScopesMode,
  sanitizeConnectorQrUrl,
  sanitizeConnectorSetupCard,
  type ConnectorSetupCardPayload,
} from "../src/index.ts";

describe("P0 Protocol: 5-IM Scan-First QR Default Templates & Pre-Warmed QR URL Contracts", () => {
  test("all 5 IM templates default to quickAuthMode='qr' with qrPlatform and intact fallback fields", () => {
    assert.deepEqual([...CONNECTOR_QR_IM_KINDS], ["feishu", "wecom", "dingtalk", "qq", "wechat"]);
    assert.deepEqual([...CONNECTOR_AUTH_SCOPES_MODES], ["read_only", "read_write"]);
    assert.ok(FEISHU_USER_OAUTH_STATUSES.includes("pending") && FEISHU_USER_OAUTH_STATUSES.includes("connected"));

    for (const kind of CONNECTOR_QR_IM_KINDS) {
      const tpl = getConnectorSetupTemplate(kind);
      assert.equal(tpl.quickAuthMode, "qr", `${kind} must default to quickAuthMode="qr"`);
      assert.equal(tpl.qrPlatform, kind, `${kind} must expose qrPlatform="${kind}"`);
      assert.ok(tpl.fields.length >= 2, `${kind} must preserve manual fallback fields`);
      assert.ok(tpl.fields.some((f) => f.secret), `${kind} must keep encrypted secret field for manual fallback`);
      assert.equal(resolveConnectorQrPlatform(kind), kind);
    }

    assert.equal(CONNECTOR_SETUP_TEMPLATES.feishu.authScopesMode, "read_only");
    assert.equal(CONNECTOR_SETUP_TEMPLATES.feishu.supportsUserOAuth, true);

    for (const nonIm of ["github", "email", "calendar", "webhook", "rss", "slack", "telegram", "discord", "custom_api"] as const) {
      const tpl = getConnectorSetupTemplate(nonIm);
      assert.equal(tpl.quickAuthMode, "vault_form", `${nonIm} must remain vault_form`);
      assert.equal(tpl.qrPlatform, undefined);
      assert.equal(resolveConnectorQrPlatform(nonIm), undefined);
    }

    // Prototype pollution safety
    for (const protoKey of ["__proto__", "constructor", "prototype", "toString", "valueOf"]) {
      assert.equal(resolveConnectorQrPlatform(protoKey), undefined);
      assert.equal(sanitizeConnectorAuthScopesMode(protoKey), undefined);
    }
  });

  test("sanitizeConnectorAuthScopesMode & sanitizeConnectorQrUrl strictly pin official IM HTTPS hosts", () => {
    assert.equal(sanitizeConnectorAuthScopesMode("read_only"), "read_only");
    assert.equal(sanitizeConnectorAuthScopesMode("read_write"), "read_write");
    assert.equal(sanitizeConnectorAuthScopesMode("full_admin"), undefined);
    assert.equal(sanitizeConnectorAuthScopesMode(""), undefined);
    assert.equal(sanitizeConnectorAuthScopesMode(null), undefined);

    // Valid official HTTPS URLs
    assert.equal(
      sanitizeConnectorQrUrl("https://open.feishu.cn/page/launcher?code=abc123", "feishu"),
      "https://open.feishu.cn/page/launcher?code=abc123",
    );
    assert.equal(
      sanitizeConnectorQrUrl("https://accounts.larksuite.com/oauth/verify?code=xyz", "feishu"),
      "https://accounts.larksuite.com/oauth/verify?code=xyz",
    );
    assert.equal(
      sanitizeConnectorQrUrl("https://work.weixin.qq.com/ai/qc/scan?scode=123", "wecom"),
      "https://work.weixin.qq.com/ai/qc/scan?scode=123",
    );
    assert.equal(
      sanitizeConnectorQrUrl("https://login.dingtalk.com/qr?c=1", "dingtalk"),
      "https://login.dingtalk.com/qr?c=1",
    );
    assert.equal(
      sanitizeConnectorQrUrl("https://q.qq.com/qqbot/connect.html?task_id=t1", "qq"),
      "https://q.qq.com/qqbot/connect.html?task_id=t1",
    );
    assert.equal(
      sanitizeConnectorQrUrl("https://weixin.qq.com/x/demo", "wechat"),
      "https://weixin.qq.com/x/demo",
    );

    // Untrusted hosts, HTTP downgrades, cross-platform mismatch, userinfo, non-443 ports, and secret query smuggling MUST be rejected
    for (const [badUrl, platform] of [
      ["http://open.feishu.cn/page/launcher", "feishu"],
      ["https://evilfeishu.cn/page/launcher", "feishu"],
      ["https://open.feishu.cn.evil.example.com/x", "feishu"],
      ["https://work.weixin.qq.com/ai/qc/1", "feishu"],
      ["https://user:pass@open.feishu.cn/page/launcher", "feishu"],
      ["https://open.feishu.cn:8443/page/launcher", "feishu"],
      ["https://open.feishu.cn/page/launcher?access_token=sk-leak-999", "feishu"],
      ["javascript:alert(1)", "feishu"],
      ["https://evil.example.com/phish", "wecom"],
      ["https://sub.work.weixin.qq.com/x", "wecom"],
      ["https://evil.q.qq.com/x", "qq"],
    ] as const) {
      assert.equal(sanitizeConnectorQrUrl(badUrl, platform), undefined, `must reject ${badUrl} for ${platform}`);
    }
  });

  test("sanitizeConnectorSetupCard preserves pre-warmed official QR fields on pending cards and strips them on connected cards", () => {
    const canary = "canary-secret-qr-must-not-leak-7788";
    const expiresAt = 1_760_000_300_000;

    const pendingCard: ConnectorSetupCardPayload = sanitizeConnectorSetupCard(
      {
        setupId: "csetup_feishu_qr_1",
        connectorKind: "feishu",
        title: "接入飞书机器人",
        reason: "需要接入飞书收发消息",
        requiredPermissions: [...CONNECTOR_SETUP_TEMPLATES.feishu.requiredPermissions],
        fields: [...CONNECTOR_SETUP_TEMPLATES.feishu.fields],
        quickAuthMode: "qr",
        provisionAttemptId: "sp_abc12345",
        qrUrl: "https://open.feishu.cn/page/launcher?code=ok",
        qrExpiresAt: expiresAt,
        authScopesMode: "read_write",
        status: "pending",
      },
      [canary],
    );
    assert.equal(pendingCard.qrPlatform, "feishu");
    assert.equal(pendingCard.provisionAttemptId, "sp_abc12345");
    assert.equal(pendingCard.qrUrl, "https://open.feishu.cn/page/launcher?code=ok");
    assert.equal(pendingCard.qrExpiresAt, expiresAt);
    assert.equal(pendingCard.authScopesMode, "read_write");
    assert.equal(pendingCard.supportsUserOAuth, true);

    // Phishing QR URL and canary-tainted QR URL must be stripped silently
    const tainted = sanitizeConnectorSetupCard(
      {
        ...pendingCard,
        provisionAttemptId: "../evil",
        qrUrl: `https://open.feishu.cn/page/launcher?code=${canary}`,
      },
      [canary],
    );
    assert.equal(tainted.provisionAttemptId, undefined);
    assert.equal(tainted.qrUrl, undefined);

    // Connected card must drop QR attempt metadata
    const connected = sanitizeConnectorSetupCard({
      ...pendingCard,
      status: "connected",
      connectedAt: expiresAt - 10_000,
    });
    assert.equal(connected.qrUrl, undefined);
    assert.equal(connected.provisionAttemptId, undefined);
    assert.equal(connected.qrExpiresAt, undefined);
  });
});
