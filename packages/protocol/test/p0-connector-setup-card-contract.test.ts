/**
 * Permanent P0 Protocol Contract Suite:
 * Inline Connector Setup Cards, built-in templates, tool capability mapping,
 * strict secret redaction invariants, and `connector_ready` / `assistant_event` frames.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ASSISTANT_CONNECTOR_KINDS,
  CONNECTOR_SETUP_CARD_STATUSES,
  CONNECTOR_SETUP_TEMPLATES,
  CONNECTOR_SETUP_TOOL_NAME,
  DYNAMIC_CONNECTOR_OWNED_TOOLS,
  containsAnyPlaintextSecret,
  getConnectorSetupTemplate,
  getUnlockedToolsForConnectorKind,
  getUnlockedToolsForConnectors,
  maskSecretPreview,
  normalizeConnectorKind,
  redactSecretPatterns,
  sanitizeConnectorSetupCard,
  type AssistantItem,
  type AssistantMessage,
  type ConnectorReadyEvent,
  type ConnectorSetupCardPayload,
  type ServerFrame,
} from "../src/index.ts";

describe("P0 Protocol: ConnectorSetupCard contracts, templates & zero-secret invariants", () => {
  test("supports all built-in connector kinds and alias normalization with explicit secret vs non-secret field specs", () => {
    assert.equal(CONNECTOR_SETUP_TOOL_NAME, "connector.request_setup");
    assert.deepEqual([...CONNECTOR_SETUP_CARD_STATUSES], ["pending", "connected", "failed", "cancelled"]);
    for (const kind of ["github", "email", "calendar", "feishu", "wecom", "dingtalk", "qq", "wechat", "webhook", "rss", "custom_api"] as const) {
      assert.ok(ASSISTANT_CONNECTOR_KINDS.includes(kind), `missing kind ${kind}`);
      const tpl = getConnectorSetupTemplate(kind);
      assert.equal(tpl.kind, kind);
      assert.ok(tpl.title.length > 0);
      assert.ok(tpl.reason === undefined);
      assert.ok(tpl.defaultReason.length > 0);
      assert.ok(tpl.requiredPermissions.length > 0);
      assert.ok(tpl.fields.length > 0);
      for (const f of tpl.fields) {
        assert.equal(typeof f.secret, "boolean");
        assert.ok(f.key.length > 0 && f.label.length > 0);
      }
    }

    assert.equal(CONNECTOR_SETUP_TEMPLATES.github.fields.some((f) => f.key === "token" && f.secret === true), true);
    assert.equal(CONNECTOR_SETUP_TEMPLATES.github.fields.some((f) => f.key === "endpoint" && f.secret === false), true);
    assert.equal(CONNECTOR_SETUP_TEMPLATES.feishu.fields.some((f) => f.key === "appSecret" && f.secret === true), true);
    assert.equal(CONNECTOR_SETUP_TEMPLATES.feishu.fields.some((f) => f.key === "appId" && f.secret === false), true);
    assert.equal(CONNECTOR_SETUP_TEMPLATES.feishu.fields.some((f) => f.key === "region" && f.kind === "select"), true);

    assert.equal(normalizeConnectorKind("gh"), "github");
    assert.equal(normalizeConnectorKind("mail"), "email");
    assert.equal(normalizeConnectorKind("caldav"), "calendar");
    assert.equal(normalizeConnectorKind("lark"), "feishu");
    assert.equal(normalizeConnectorKind("qiwei"), "wecom");
    assert.equal(normalizeConnectorKind("ding"), "dingtalk");
    assert.equal(normalizeConnectorKind("hook"), "webhook");
    assert.equal(normalizeConnectorKind("feed"), "rss");
    assert.equal(normalizeConnectorKind("api"), "custom_api");
    assert.equal(normalizeConnectorKind("unknown_xyz"), null);
  });

  test("sanitizeConnectorSetupCard strips plaintext secrets, accidental secret defaultValues, and bearer tokens", () => {
    const fakeSecret = "vault-token-must-never-leak-774422";
    const rawCard: ConnectorSetupCardPayload = {
      setupId: "csetup_test_01",
      connectorKind: "github",
      title: `接入 GitHub (${fakeSecret})`,
      reason: `需要用 Bearer ${fakeSecret} 拉取仓库`,
      requiredPermissions: ["读取仓库", `额外权限 ${fakeSecret}`],
      fields: [
        {
          key: "token",
          label: "个人访问令牌",
          secret: true,
          required: true,
          defaultValue: fakeSecret,
        },
        {
          key: "endpoint",
          label: "接口地址",
          secret: false,
          defaultValue: "https://api.github.com",
        },
      ],
      status: "failed",
      statusMessage: `鉴权失败：${fakeSecret}`,
      resumeTask: `帮我查一下 Issue ${fakeSecret}`,
      accountHint: fakeSecret,
    };

    const sanitized = sanitizeConnectorSetupCard(rawCard, [fakeSecret]);
    const serialized = JSON.stringify(sanitized);
    assert.equal(containsAnyPlaintextSecret(serialized, [fakeSecret]), false);
    assert.equal(sanitized.fields[0]?.defaultValue, undefined);
    assert.equal(sanitized.fields[1]?.defaultValue, "https://api.github.com");
    assert.match(sanitized.statusMessage ?? "", /\[已脱敏\]/);
    assert.equal(maskSecretPreview("short"), null);
    assert.equal(maskSecretPreview("abcdefgh1234"), "••••1234");
    assert.equal(redactSecretPatterns("header Bearer secret_value_abcdef12345"), "header [已脱敏]");
  });

  test("maps unlocked tools per connector kind and excludes disabled or failed connectors", () => {
    assert.ok(DYNAMIC_CONNECTOR_OWNED_TOOLS.has("connector.github_api"));
    assert.ok(getUnlockedToolsForConnectorKind("github").includes("connector.github_api"));
    assert.ok(getUnlockedToolsForConnectorKind("feishu").includes("reply_feishu_dm"));
    assert.ok(getUnlockedToolsForConnectorKind("calendar").includes("connector.calendar_sync"));

    const unlocked = getUnlockedToolsForConnectors([
      { kind: "github", enabled: true, lastTestOk: true },
      { kind: "email", enabled: false, lastTestOk: true },
      { kind: "webhook", enabled: true, lastTestOk: false },
      { kind: "rss", enabled: true, liveState: "connected" },
    ]);
    assert.ok(unlocked.includes("connector.github_api"));
    assert.ok(unlocked.includes("connector.rss_read"));
    assert.equal(unlocked.includes("connector.email_bridge"), false);
    assert.equal(unlocked.includes("connector.webhook_dispatch"), false);
  });

  test("AssistantItem / AssistantMessage and ServerFrame accept connectorSetupCard and connector_ready events", () => {
    const card: ConnectorSetupCardPayload = sanitizeConnectorSetupCard({
      setupId: "csetup_wire_1",
      connectorKind: "github",
      title: "接入 GitHub",
      reason: "读取仓库 Issue",
      requiredPermissions: ["读取仓库"],
      fields: [...CONNECTOR_SETUP_TEMPLATES.github.fields],
      status: "pending",
      resumeTask: "查一下最新 Issue",
    });
    const item: AssistantMessage = {
      id: "item-csetup_wire_1",
      ts: 1_760_000_000_000,
      role: "assistant",
      text: "",
      connectorSetupCard: card,
    };
    const asItem: AssistantItem = item;
    const readyEvent: ConnectorReadyEvent = {
      connectorId: "conn_github_1",
      connectorKind: "github",
      setupIds: [card.setupId],
      unlockedTools: ["connector.github_api"],
      configuredVia: "inline_card",
      readyAt: 1_760_000_005_000,
      label: "GitHub",
    };
    const frames: ServerFrame[] = [
      { type: "assistant_item", item: asItem },
      { type: "connector_ready", event: readyEvent },
      { type: "assistant_event", kind: "connector_ready", event: readyEvent, item: asItem },
    ];
    assert.equal(frames.length, 3);
    assert.equal(JSON.parse(JSON.stringify(frames[2])).event.setupIds[0], "csetup_wire_1");
  });
});
