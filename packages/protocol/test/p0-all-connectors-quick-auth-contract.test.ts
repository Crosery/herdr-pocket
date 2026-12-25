/**
 * Permanent P0 Protocol Contract Suite:
 * - ALL 14 connectors in `CONNECTOR_SETUP_TEMPLATES` expose non-`"vault_form"` zero-friction
 *   `preferredQuickAuthMode` and `resolveDefaultConnectorQuickAuthMode(kind)`.
 * - Strict official HTTPS-only host pinning for `sanitizeConnectorQuickAuthUrl` (port 443,
 *   zero userinfo, zero sensitive query parameters, unknown hosts rejected fail-closed).
 * - `STANDARD_EMAIL_PROVIDER_HOSTS` covers all 6 email presets; Calendar presets expose honest
 *   official subscription portal links with zero broken CalDAV root endpoints or dev jargon.
 * - `CONNECTOR_PROVISION_ATTEMPT_ID_RE` accepts `sp_*`, `fuo_*`, `cqa_*` and rejects traversal/prototype keys.
 * - `sanitizeConnectorSetupCard` preserves pending quick-auth metadata and connected non-secret `webhookUrl`,
 *   redacts canary secrets, and strips ephemeral fields on `connected`/`cancelled`.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ASSISTANT_CONNECTOR_KINDS,
  CONNECTOR_PROVISION_ATTEMPT_ID_RE,
  CONNECTOR_QUICK_AUTH_METADATA,
  CONNECTOR_QUICK_AUTH_MODES,
  CONNECTOR_SETUP_TEMPLATES,
  GITHUB_DEVICE_VERIFY_URL,
  GITHUB_FINE_GRAINED_TOKEN_URL,
  STANDARD_EMAIL_PROVIDER_HOSTS,
  containsAnyPlaintextSecret,
  getConnectorQuickAuthMeta,
  getConnectorSetupTemplate,
  isValidConnectorQuickAuthMode,
  resolveDefaultConnectorQuickAuthMode,
  sanitizeConnectorQuickAuthUrl,
  sanitizeConnectorSetupCard,
  sanitizeDeviceUserCode,
  type AssistantConnectorKind,
  type ConnectorSetupCardPayload,
  type ZeroFrictionConnectorQuickAuthMode,
} from "../src/index.ts";

const SAMPLE_EXPIRES_AT_MS = 1_760_000_600_000;
const SAMPLE_CONNECTED_AT_MS = 1_760_000_590_000;
const TOTAL_CONNECTOR_COUNT = 14;
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FORBIDDEN_CLIENT_COPY_RE = /连接器|配置|工具箱/;
const DEV_JARGON_RE = /\b(?:CalDAV|ICS|AES-256)\b/i;

const EXPECTED_ZERO_FRICTION_MODES: Readonly<Record<AssistantConnectorKind, ZeroFrictionConnectorQuickAuthMode>> = {
  feishu: "qr",
  wecom: "qr",
  dingtalk: "qr",
  qq: "qr",
  wechat: "qr",
  github: "device_flow",
  slack: "oauth_link",
  discord: "oauth_link",
  telegram: "oauth_link",
  email: "auto_discover",
  calendar: "auto_discover",
  rss: "auto_discover",
  webhook: "managed_webhook",
  custom_api: "auto_discover",
};

describe("P0 Protocol: All-14 Connectors Zero-Friction Quick-Auth Contracts & Security Sanitization", () => {
  test("ALL 14 connectors expose non-vault_form preferredQuickAuthMode, clean Chinese CTA labels, and manual fallback fields", () => {
    assert.equal(ASSISTANT_CONNECTOR_KINDS.length, TOTAL_CONNECTOR_COUNT);
    assert.equal(Object.keys(CONNECTOR_SETUP_TEMPLATES).length, TOTAL_CONNECTOR_COUNT);
    assert.equal(Object.keys(CONNECTOR_QUICK_AUTH_METADATA).length, TOTAL_CONNECTOR_COUNT);

    for (const mode of ["qr", "device_flow", "oauth_link", "auto_discover", "managed_webhook", "vault_form"] as const) {
      assert.ok(CONNECTOR_QUICK_AUTH_MODES.includes(mode), `missing quickAuthMode ${mode}`);
      assert.equal(isValidConnectorQuickAuthMode(mode), true);
    }
    assert.equal(isValidConnectorQuickAuthMode("invalid_mode"), false);
    assert.equal(isValidConnectorQuickAuthMode("__proto__"), false);

    for (const kind of ASSISTANT_CONNECTOR_KINDS) {
      const tpl = getConnectorSetupTemplate(kind);
      const meta = getConnectorQuickAuthMeta(kind);
      const resolved = resolveDefaultConnectorQuickAuthMode(kind);

      assert.equal(resolved, EXPECTED_ZERO_FRICTION_MODES[kind], `${kind} default quick-auth mode mismatch`);
      assert.equal(tpl.preferredQuickAuthMode, EXPECTED_ZERO_FRICTION_MODES[kind]);
      assert.notEqual(resolved as string, "vault_form", `${kind} must default to a zero-friction non-vault_form mode`);
      assert.ok(meta.quickAuthActionLabel.length >= 4, `${kind} must expose a clear Chinese CTA label`);
      assert.equal(EMOJI_RE.test(meta.quickAuthActionLabel), false, `${kind} CTA label must contain 0 Emoji`);
      assert.equal(FORBIDDEN_CLIENT_COPY_RE.test(meta.quickAuthActionLabel), false, `${kind} CTA label must avoid retired client copy`);
      assert.equal(DEV_JARGON_RE.test(meta.quickAuthActionLabel), false, `${kind} CTA label must avoid dev jargon`);
      assert.ok(tpl.fields.length >= 1, `${kind} must retain manual fallback fields`);

      if (meta.quickAuthUrl) {
        assert.equal(
          sanitizeConnectorQuickAuthUrl(meta.quickAuthUrl, kind),
          new URL(meta.quickAuthUrl).href,
          `${kind} built-in quickAuthUrl must pass strict official host pinning`,
        );
      }
      for (const preset of meta.quickAuthPresets ?? []) {
        assert.equal(EMOJI_RE.test(preset.label), false);
        assert.equal(FORBIDDEN_CLIENT_COPY_RE.test(preset.label), false);
        assert.equal(DEV_JARGON_RE.test(preset.label), false);
        if (preset.hint) {
          assert.equal(FORBIDDEN_CLIENT_COPY_RE.test(preset.hint), false);
          assert.equal(DEV_JARGON_RE.test(preset.hint), false, `${kind} preset ${preset.id} hint must avoid dev jargon`);
        }
        if (preset.authUrl) {
          assert.ok(sanitizeConnectorQuickAuthUrl(preset.authUrl, kind), `${kind} preset ${preset.id} authUrl must pass host pinning`);
        }
        if (preset.endpoint) {
          assert.ok(sanitizeConnectorQuickAuthUrl(preset.endpoint, kind), `${kind} preset ${preset.id} endpoint must pass host pinning`);
        }
      }
    }

    const emailPresets = CONNECTOR_QUICK_AUTH_METADATA.email.quickAuthPresets ?? [];
    assert.equal(emailPresets.length, 6, "email must expose all 6 standard provider presets");
    for (const ep of emailPresets) {
      assert.ok(ep.endpoint, `email preset ${ep.id} must specify endpoint`);
      const host = new URL(ep.endpoint).hostname.toLowerCase();
      assert.equal(STANDARD_EMAIL_PROVIDER_HOSTS.has(host), true, `STANDARD_EMAIL_PROVIDER_HOSTS must whitelist ${host}`);
    }

    const calPresets = CONNECTOR_QUICK_AUTH_METADATA.calendar.quickAuthPresets ?? [];
    assert.equal(calPresets.length, 4, "calendar must expose 4 major provider portals");
    for (const cp of calPresets) {
      assert.ok(cp.authUrl, `calendar preset ${cp.id} must provide official portal authUrl`);
      assert.equal(cp.endpoint, undefined, `calendar preset ${cp.id} must not prefill broken CalDAV root endpoint`);
    }
    assert.equal(DEV_JARGON_RE.test(CONNECTOR_SETUP_TEMPLATES.calendar.fields[0]?.label ?? ""), false);
  });

  test("strict official HTTPS URL sanitization, device user code validation, and attempt ID regex reject spoofing & traversal", () => {
    assert.equal(sanitizeConnectorQuickAuthUrl(GITHUB_DEVICE_VERIFY_URL, "github"), GITHUB_DEVICE_VERIFY_URL);
    assert.equal(sanitizeConnectorQuickAuthUrl(GITHUB_FINE_GRAINED_TOKEN_URL, "github"), GITHUB_FINE_GRAINED_TOKEN_URL);
    assert.equal(sanitizeConnectorQuickAuthUrl("https://api.slack.com/apps?new_app=1", "slack"), "https://api.slack.com/apps?new_app=1");
    assert.equal(sanitizeConnectorQuickAuthUrl("https://discord.com/developers/applications", "discord"), "https://discord.com/developers/applications");
    assert.equal(sanitizeConnectorQuickAuthUrl("https://t.me/BotFather", "telegram"), "https://t.me/BotFather");
    assert.equal(sanitizeConnectorQuickAuthUrl("https://mail.qq.com/", "email"), "https://mail.qq.com/");
    assert.equal(sanitizeConnectorQuickAuthUrl("https://www.icloud.com/calendar/", "calendar"), "https://www.icloud.com/calendar/");

    for (const [badUrl, kind] of [
      ["http://github.com/login/device", "github"],
      ["https://github.com:8443/login/device", "github"],
      ["https://user:pass@github.com/login/device", "github"],
      ["https://github.com/login/device?access_token=secret_1234", "github"],
      ["https://github.com.evil.example.com/login/device", "github"],
      ["https://evilgithub.com/login/device", "github"],
      ["https://t.me/BotFather", "github"],
      ["javascript:alert(1)", "slack"],
      ["https://evil.example.com/phish", "discord"],
      ["https://sub.t.me/BotFather", "telegram"],
      ["https://evil.example.com/webhook", "webhook"],
      ["https://evil.example.com/feed.xml", "rss"],
    ] as const) {
      assert.equal(sanitizeConnectorQuickAuthUrl(badUrl, kind), undefined, `must reject ${badUrl} for ${kind}`);
    }

    assert.equal(sanitizeDeviceUserCode("WDJB-MJHT"), "WDJB-MJHT");
    assert.equal(sanitizeDeviceUserCode("  ABCD-1234  "), "ABCD-1234");
    for (const badCode of ["", "ab", "bad code", "<script>", "a".repeat(30)]) {
      assert.equal(sanitizeDeviceUserCode(badCode), undefined, `must reject device code ${badCode}`);
    }

    assert.equal(CONNECTOR_PROVISION_ATTEMPT_ID_RE.test("sp_abc12345"), true);
    assert.equal(CONNECTOR_PROVISION_ATTEMPT_ID_RE.test("fuo_abc12345"), true);
    assert.equal(CONNECTOR_PROVISION_ATTEMPT_ID_RE.test("cqa_abc12345"), true);
    for (const badId of ["../evil", "cqa_ab", "other_123456", "__proto__", "constructor", "cqa_bad/slash"]) {
      assert.equal(CONNECTOR_PROVISION_ATTEMPT_ID_RE.test(badId), false, `must reject attemptId ${badId}`);
    }
  });

  test("sanitizeConnectorSetupCard preserves pending quick-auth metadata & connected non-secret webhookUrl, redacts canaries, and strips ephemeral fields", () => {
    const canary = "canary-quick-auth-secret-must-never-leak-9944";
    const pendingGithub: ConnectorSetupCardPayload = sanitizeConnectorSetupCard(
      {
        setupId: "csetup_gh_df_1",
        connectorKind: "github",
        title: "接入 GitHub",
        reason: "读取仓库 Issue",
        requiredPermissions: [...CONNECTOR_SETUP_TEMPLATES.github.requiredPermissions],
        fields: [...CONNECTOR_SETUP_TEMPLATES.github.fields],
        quickAuthMode: "device_flow",
        quickAuthActionLabel: "前往 GitHub 一键授权",
        quickAuthUrl: GITHUB_DEVICE_VERIFY_URL,
        deviceUserCode: "WDJB-MJHT",
        quickAuthAttemptId: "cqa_gh123456",
        quickAuthExpiresAt: SAMPLE_EXPIRES_AT_MS,
        status: "pending",
      },
      [canary],
    );
    assert.equal(pendingGithub.quickAuthMode, "device_flow");
    assert.equal(pendingGithub.quickAuthActionLabel, "前往 GitHub 一键授权");
    assert.equal(pendingGithub.quickAuthUrl, GITHUB_DEVICE_VERIFY_URL);
    assert.equal(pendingGithub.deviceUserCode, "WDJB-MJHT");
    assert.equal(pendingGithub.quickAuthAttemptId, "cqa_gh123456");
    assert.equal(pendingGithub.quickAuthExpiresAt, SAMPLE_EXPIRES_AT_MS);

    const tainted = sanitizeConnectorSetupCard(
      {
        ...pendingGithub,
        quickAuthActionLabel: `前往授权 ${canary}`,
        quickAuthUrl: `https://github.com/login/device?state=${canary}`,
        quickAuthAttemptId: "../evil",
        quickAuthPresets: [
          { id: "ok_preset", label: `邮箱 ${canary}`, authUrl: "https://evil.example.com/phish", hint: `不要泄露 ${canary}` },
          { id: "__proto__", label: "Bad", authUrl: "https://github.com/login/device" },
        ],
      },
      [canary],
    );
    assert.equal(containsAnyPlaintextSecret(JSON.stringify(tainted), [canary]), false, "sanitized card must never contain canary secret");
    assert.equal(tainted.quickAuthUrl, undefined);
    assert.equal(tainted.quickAuthAttemptId, undefined);
    assert.equal(tainted.quickAuthPresets?.length, 1);
    assert.equal(tainted.quickAuthPresets?.[0]?.authUrl, undefined);

    const connectedWebhook = sanitizeConnectorSetupCard(
      {
        ...pendingGithub,
        connectorKind: "webhook",
        status: "connected",
        connectedAt: SAMPLE_CONNECTED_AT_MS,
        webhookUrl: "https://pocket.example.com/v1/assistant/webhooks/whk_clean123",
      },
      [canary],
    );
    assert.equal(connectedWebhook.webhookUrl, "https://pocket.example.com/v1/assistant/webhooks/whk_clean123");
    assert.equal(connectedWebhook.quickAuthUrl, undefined);
    assert.equal(connectedWebhook.deviceUserCode, undefined);

    const badWebhookUrlCard = sanitizeConnectorSetupCard({
      ...connectedWebhook,
      webhookUrl: "https://pocket.example.com/v1/assistant/webhooks/whk_1?token=leak123",
    });
    assert.equal(badWebhookUrlCard.webhookUrl, undefined, "webhookUrl with credential query must be stripped");

    const cancelled = sanitizeConnectorSetupCard({
      ...connectedWebhook,
      status: "cancelled",
    });
    assert.equal(cancelled.quickAuthUrl, undefined);
    assert.equal(cancelled.deviceUserCode, undefined);
    assert.equal(cancelled.quickAuthAttemptId, undefined);
    assert.equal(cancelled.quickAuthExpiresAt, undefined);
    assert.equal(cancelled.webhookUrl, undefined);
  });
});
