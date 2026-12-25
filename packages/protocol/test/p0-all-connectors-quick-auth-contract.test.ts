/**
 * Permanent P0 Protocol Contract Suite:
 * - ALL 14 connectors in `CONNECTOR_SETUP_TEMPLATES` expose non-`"vault_form"` zero-friction
 *   `preferredQuickAuthMode` and `resolveDefaultConnectorQuickAuthMode(kind)`.
 * - Strict official HTTPS-only host pinning for `sanitizeConnectorQuickAuthUrl` (port 443,
 *   zero userinfo, zero sensitive query parameters, unknown hosts rejected fail-closed).
 * - `CONNECTOR_PROVISION_ATTEMPT_ID_RE` accepts `sp_*`, `fuo_*`, `cqa_*` and rejects traversal/prototype keys.
 * - `sanitizeConnectorSetupCard` preserves pending quick-auth metadata, redacts canary secrets,
 *   and strips ephemeral quick-auth fields (`quickAuthUrl`, `deviceUserCode`, `quickAuthAttemptId`,
 *   `quickAuthExpiresAt`) once `connected` or `cancelled`.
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
        if (preset.hint) assert.equal(FORBIDDEN_CLIENT_COPY_RE.test(preset.hint), false);
        if (preset.authUrl) {
          assert.ok(sanitizeConnectorQuickAuthUrl(preset.authUrl, kind), `${kind} preset ${preset.id} authUrl must pass host pinning`);
        }
        if (preset.endpoint) {
          assert.ok(sanitizeConnectorQuickAuthUrl(preset.endpoint, kind), `${kind} preset ${preset.id} endpoint must pass host pinning`);
        }
      }
    }

    assert.ok((CONNECTOR_QUICK_AUTH_METADATA.email.quickAuthPresets?.length ?? 0) >= 5, "email must expose common provider presets");
    assert.ok((CONNECTOR_QUICK_AUTH_METADATA.calendar.quickAuthPresets?.length ?? 0) >= 4, "calendar must expose common CalDAV presets");
  });

  test("strict official HTTPS URL sanitization, device user code validation, and attempt ID regex reject spoofing & traversal", () => {
    assert.equal(sanitizeConnectorQuickAuthUrl(GITHUB_DEVICE_VERIFY_URL, "github"), GITHUB_DEVICE_VERIFY_URL);
    assert.equal(sanitizeConnectorQuickAuthUrl(GITHUB_FINE_GRAINED_TOKEN_URL, "github"), GITHUB_FINE_GRAINED_TOKEN_URL);
    assert.equal(sanitizeConnectorQuickAuthUrl("https://api.slack.com/apps?new_app=1", "slack"), "https://api.slack.com/apps?new_app=1");
    assert.equal(sanitizeConnectorQuickAuthUrl("https://discord.com/developers/applications", "discord"), "https://discord.com/developers/applications");
    assert.equal(sanitizeConnectorQuickAuthUrl("https://t.me/BotFather", "telegram"), "https://t.me/BotFather");
    assert.equal(sanitizeConnectorQuickAuthUrl("https://mail.qq.com/", "email"), "https://mail.qq.com/");
    assert.equal(sanitizeConnectorQuickAuthUrl("https://caldav.icloud.com/", "calendar"), "https://caldav.icloud.com/");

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

  test("sanitizeConnectorSetupCard preserves pending quick-auth metadata, redacts canary secrets, and strips ephemeral fields on connected/cancelled", () => {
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

    for (const terminalStatus of ["connected", "cancelled"] as const) {
      const done = sanitizeConnectorSetupCard({
        ...pendingGithub,
        status: terminalStatus,
        connectedAt: SAMPLE_CONNECTED_AT_MS,
      });
      assert.equal(done.quickAuthUrl, undefined, `${terminalStatus} card must clear quickAuthUrl`);
      assert.equal(done.deviceUserCode, undefined, `${terminalStatus} card must clear deviceUserCode`);
      assert.equal(done.quickAuthAttemptId, undefined, `${terminalStatus} card must clear quickAuthAttemptId`);
      assert.equal(done.quickAuthExpiresAt, undefined, `${terminalStatus} card must clear quickAuthExpiresAt`);
    }
  });
});
