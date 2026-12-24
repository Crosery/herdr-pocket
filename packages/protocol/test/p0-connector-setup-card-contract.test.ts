/**
 * Permanent P0 Protocol Contract Suite:
 * Inline Connector Setup Cards, pure-underscore tool names, prototype-safe lookups,
 * strict field/endpoint secret redaction invariants, Chinese capability labels,
 * and `connector_ready` / `assistant_event` wire frames.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ASSISTANT_CONNECTOR_KINDS,
  CONNECTOR_SETUP_CARD_STATUSES,
  CONNECTOR_SETUP_ID_RE,
  CONNECTOR_SETUP_TEMPLATES,
  CONNECTOR_SETUP_TOOL_NAME,
  CONNECTOR_TOOL_NAME_RE,
  DYNAMIC_CONNECTOR_OWNED_TOOLS,
  DYNAMIC_CONNECTOR_TOOL_MAP,
  connectorTemplateAllowsEndpoint,
  containsAnyPlaintextSecret,
  formatUnlockedConnectorToolLabel,
  getConnectorSetupTemplate,
  getUnlockedToolsForConnectorKind,
  getUnlockedToolsForConnectors,
  hasUnsafeEndpointCredentials,
  isValidConnectorSetupId,
  maskSecretPreview,
  normalizeConnectorKind,
  redactSecretPatterns,
  sanitizeConnectorSetupCard,
  sanitizeConnectorSetupFieldSpec,
  type AssistantItem,
  type AssistantMessage,
  type ConnectorReadyEvent,
  type ConnectorSetupCardPayload,
  type ServerFrame,
} from "../src/index.ts";

describe("P0 Protocol: ConnectorSetupCard contracts, pure-underscore tool names, prototype safety & redaction", () => {
  test("[P0-0] all connector tool names strictly use pure underscores matching Anthropic/OpenAI wire regex", () => {
    assert.equal(CONNECTOR_SETUP_TOOL_NAME, "connector_request_setup");
    assert.match(CONNECTOR_SETUP_TOOL_NAME, CONNECTOR_TOOL_NAME_RE);
    assert.equal(CONNECTOR_SETUP_TOOL_NAME.includes("."), false);

    for (const tool of DYNAMIC_CONNECTOR_OWNED_TOOLS) {
      assert.match(tool, CONNECTOR_TOOL_NAME_RE, `owned tool ${tool} must match ^[a-zA-Z0-9_-]{1,64}$`);
      assert.equal(tool.includes("."), false, `owned tool ${tool} must not contain dot`);
    }
    for (const [kind, tools] of Object.entries(DYNAMIC_CONNECTOR_TOOL_MAP)) {
      for (const tool of tools) {
        assert.match(tool, CONNECTOR_TOOL_NAME_RE, `tool ${tool} for ${kind} must match ^[a-zA-Z0-9_-]{1,64}$`);
        assert.equal(tool.includes("."), false);
      }
    }
  });

  test("[P0-3] built-in templates, aliases, and prototype-chain hardening reject constructor/__proto__/toString", () => {
    assert.deepEqual([...CONNECTOR_SETUP_CARD_STATUSES], ["pending", "connected", "failed", "cancelled"]);
    for (const kind of ["github", "email", "calendar", "feishu", "wecom", "dingtalk", "qq", "wechat", "webhook", "rss", "custom_api"] as const) {
      assert.ok(ASSISTANT_CONNECTOR_KINDS.includes(kind), `missing kind ${kind}`);
      const tpl = getConnectorSetupTemplate(kind);
      assert.equal(tpl.kind, kind);
      assert.ok(tpl.title.length > 0 && tpl.defaultReason.length > 0);
      assert.ok(tpl.requiredPermissions.length > 0 && tpl.fields.length > 0);
      for (const f of tpl.fields) {
        assert.equal(typeof f.secret, "boolean");
        assert.ok(f.key.length > 0 && f.label.length > 0);
      }
    }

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

    // Prototype chain keys MUST NEVER match templates or aliases!
    for (const bad of ["constructor", "__proto__", "prototype", "toString", "valueOf", "hasOwnProperty"]) {
      assert.equal(normalizeConnectorKind(bad), null, `normalizeConnectorKind(${bad}) must return null`);
      assert.equal(isValidConnectorSetupId(bad), false, `isValidConnectorSetupId(${bad}) must reject prototype key`);
    }
    assert.equal(isValidConnectorSetupId("csetup_abc123-XYZ"), true);
    assert.equal(CONNECTOR_SETUP_ID_RE.test("csetup_abc123-XYZ"), true);
    assert.equal(isValidConnectorSetupId("../evil"), false);
    assert.equal(isValidConnectorSetupId("bad.dot"), false);
    assert.equal(isValidConnectorSetupId(""), false);

    assert.equal(connectorTemplateAllowsEndpoint("github"), true);
    assert.equal(connectorTemplateAllowsEndpoint("feishu"), false);
    assert.equal(connectorTemplateAllowsEndpoint("telegram"), false);
  });

  test("[P0-4] field specs, card text, and endpoint credential guards redact canary secrets completely", () => {
    const canaryA = "sk-test-secret-canary-field-00112233";
    const canaryB = "sk-test-secret-canary-opt-44556677";

    const fieldClean = sanitizeConnectorSetupFieldSpec(
      {
        key: "endpoint",
        label: `地址 ${canaryA}`,
        placeholder: `例如 Bearer ${canaryA}`,
        hint: `提示：${canaryA}`,
        secret: false,
        defaultValue: `https://api.example.com/?api_key=${canaryA}`,
        options: [{ value: canaryB, label: `选项 ${canaryB}` }],
      },
      [canaryA, canaryB],
    );
    assert.equal(containsAnyPlaintextSecret(JSON.stringify(fieldClean), [canaryA, canaryB]), false);

    const rawCard: ConnectorSetupCardPayload = {
      setupId: "csetup_test_01",
      connectorKind: "github",
      title: `接入 GitHub (${canaryA})`,
      reason: `需要用 Bearer ${canaryA} 拉取仓库`,
      requiredPermissions: ["读取仓库", `额外权限 ${canaryA}`],
      fields: [
        { key: "token", label: `令牌 ${canaryA}`, placeholder: canaryA, hint: canaryA, secret: true, required: true, defaultValue: canaryA },
        { key: "endpoint", label: "接口地址", secret: false, defaultValue: "https://api.github.com" },
      ],
      status: "failed",
      statusMessage: `鉴权失败：${canaryA}`,
      resumeTask: `帮我查一下 Issue ${canaryA}`,
      accountHint: canaryA,
    };

    const sanitized = sanitizeConnectorSetupCard(rawCard, [canaryA]);
    const serialized = JSON.stringify(sanitized);
    assert.equal(containsAnyPlaintextSecret(serialized, [canaryA]), false);
    assert.equal(sanitized.fields[0]?.defaultValue, undefined);
    assert.equal(sanitized.fields[1]?.defaultValue, "https://api.github.com");
    assert.match(sanitized.statusMessage ?? "", /\[已脱敏\]/);
    assert.equal(maskSecretPreview("short"), null);
    assert.equal(maskSecretPreview("abcdefgh1234"), "••••1234");
    assert.equal(redactSecretPatterns("header Bearer secret_value_abcdef12345"), "header [已脱敏]");

    assert.equal(hasUnsafeEndpointCredentials("https://user:pass@api.example.com/v1").unsafe, true);
    assert.equal(hasUnsafeEndpointCredentials("https://api.example.com/v1?api_key=abc123").unsafe, true);
    assert.equal(hasUnsafeEndpointCredentials("https://api.example.com/v1?token=xyz").unsafe, true);
    assert.equal(hasUnsafeEndpointCredentials("https://api.example.com/v1?state=open").unsafe, false);
  });

  test("[P0-5] unlocked tool mapping and clean Chinese capability labels never leak raw English IDs", () => {
    assert.ok(DYNAMIC_CONNECTOR_OWNED_TOOLS.has("connector_github_api"));
    assert.ok(getUnlockedToolsForConnectorKind("github").includes("connector_github_api"));
    assert.ok(getUnlockedToolsForConnectorKind("feishu").includes("reply_feishu_dm"));
    assert.ok(getUnlockedToolsForConnectorKind("calendar").includes("connector_calendar_sync"));

    const unlocked = getUnlockedToolsForConnectors([
      { kind: "github", enabled: true, lastTestOk: true },
      { kind: "email", enabled: false, lastTestOk: true },
      { kind: "webhook", enabled: true, lastTestOk: false },
      { kind: "rss", enabled: true, liveState: "connected" },
    ]);
    assert.ok(unlocked.includes("connector_github_api"));
    assert.ok(unlocked.includes("connector_rss_read"));
    assert.equal(unlocked.includes("connector_email_bridge"), false);
    assert.equal(unlocked.includes("connector_webhook_dispatch"), false);

    assert.equal(formatUnlockedConnectorToolLabel("connector_github_api"), "读取 GitHub 仓库与 Issue");
    assert.equal(formatUnlockedConnectorToolLabel("connector_calendar_sync"), "外部日历同步");
    assert.equal(formatUnlockedConnectorToolLabel("reply_feishu_dm"), "回复飞书私聊");
    assert.equal(formatUnlockedConnectorToolLabel("unknown_internal_tool_xyz"), "外部扩展能力");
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
      createdAt: 1_760_000_000_000,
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
      unlockedTools: ["connector_github_api"],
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
