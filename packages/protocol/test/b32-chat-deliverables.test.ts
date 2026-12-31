import assert from "node:assert/strict";
import test from "node:test";
import {
  CHAT_DELIVERABLE_BRIDGE_NAMESPACE,
  CHAT_DELIVERABLE_EVENT_SUBTYPE,
  CHAT_DELIVERABLE_LIMITS,
  CHAT_DELIVERABLE_WIDGET_SANDBOX,
  CHAT_WIDGET_THEME_DARK,
  CHAT_WIDGET_THEME_LIGHT,
  WIDGET_REDACTED_PLACEHOLDER,
  buildChatDeliverableConvEvent,
  buildDeliverableHttpUrl,
  buildSandboxedWidgetSrcdoc,
  buildWidgetThemeCssVars,
  checkSensitiveDeliverablePath,
  clampWidgetHeightPx,
  inferDeliverableMime,
  isDeliverableWhitelisted,
  isSensitiveDeliverablePath,
  parseChatDeliverableEvent,
  parseWidgetBridgeMessage,
  rewriteHoverForTouchCss,
  sanitizeDeliverableDisplayPath,
  sanitizeWidgetPromptPayload,
  type ChatDeliverableCardItem,
  type ChatDeliverableFileItem,
  type ChatDeliverablePhotoItem,
} from "../src/index.ts";

const VALID_TOKEN = "AbCdEfGhIjKlMnOpQrStUvWx";

test("sensitive path guard blocks credential trees, private keys, secret env files, system files, and traversal", () => {
  const blocked = [
    "~/.ssh/id_rsa",
    "/home/alice/.ssh/config",
    "/workspace/demo/.env",
    "/workspace/demo/.env.local",
    "/workspace/demo/.env.production",
    "/workspace/demo/id_rsa",
    "/workspace/demo/id_ed25519",
    "/workspace/demo/id_ecdsa.pub",
    "/Users/demo/Library/Keychains/login.keychain-db",
    "/home/demo/keychain/vault.txt",
    "~/.aws/credentials",
    "C:\\Users\\demo\\.aws\\config",
    "/etc/shadow",
    "/private/etc/shadow",
    "/etc/sudoers",
    "/proc/self/environ",
    "/workspace/demo/tls/server.pem",
    "/workspace/demo/tls/private.key",
    "/home/demo/.config/atmamis/hostd.json",
    "/home/demo/.config/herdr-pocket/hostd.json",
    "../secret.txt",
    "reports/../../.env",
    "file:///etc/passwd",
    "safe.txt\0.png",
    "",
  ];
  for (const p of blocked) {
    const res = checkSensitiveDeliverablePath(p);
    assert.equal(res.ok, false, `expected path to be blocked: ${JSON.stringify(p)}`);
    assert.equal(isSensitiveDeliverablePath(p), true);
  }

  const allowed = [
    "/workspace/demo/reports/q1-summary.pdf",
    "/workspace/demo/.env.example",
    "/workspace/demo/.env.sample",
    "/workspace/demo/assets/architecture.png",
    "docs/release-notes.md",
    "~/Documents/export.csv",
  ];
  for (const p of allowed) {
    const res = checkSensitiveDeliverablePath(p);
    assert.equal(res.ok, true, `expected safe path to pass: ${JSON.stringify(p)}`);
  }
});

test("display path sanitization shortens workspace and home prefixes without leaking control characters", () => {
  assert.equal(
    sanitizeDeliverableDisplayPath("/workspace/demo/out/report.pdf", { cwd: "/workspace/demo", homeDir: "/home/demo" }),
    "out/report.pdf",
  );
  assert.equal(
    sanitizeDeliverableDisplayPath("/home/demo/exports/photo.png", { cwd: "/workspace/demo", homeDir: "/home/demo" }),
    "~/exports/photo.png",
  );
  assert.equal(
    sanitizeDeliverableDisplayPath("  /tmp/report\u0007.txt  "),
    "/tmp/report.txt",
  );
});

test("discriminated union deliverables round-trip cleanly through lightweight ConvEvent and reject tampered sensitive paths", () => {
  const fileItem: ChatDeliverableFileItem = {
    kind: "file",
    id: "f-1",
    version: 1,
    sessionKey: "codex:sess-1",
    createdAt: 1735689600000,
    token: VALID_TOKEN,
    path: "dist/report.pdf",
    fileName: "report.pdf",
    mime: "application/pdf",
    sizeBytes: 4096,
    title: "季度验收报告",
  };
  const photoItem: ChatDeliverablePhotoItem = {
    kind: "photo",
    id: "p-1",
    version: 1,
    sessionKey: "codex:sess-1",
    createdAt: 1735689601000,
    token: VALID_TOKEN,
    path: "shots/ui.png",
    fileName: "ui.png",
    mime: "image/png",
    sizeBytes: 8192,
    width: 1280,
    height: 720,
    caption: "渲染截图",
  };
  const cardItem: ChatDeliverableCardItem = {
    kind: "card",
    id: "c-1",
    version: 1,
    sessionKey: "codex:sess-1",
    createdAt: 1735689602000,
    token: VALID_TOKEN,
    title: "部署确认微组件",
    html: "<button onclick=\"pocketSendPrompt('confirm')\">确认</button>",
    heightHintPx: 260,
    allowPromptBridge: true,
  };

  for (const item of [fileItem, photoItem, cardItem]) {
    const ev = buildChatDeliverableConvEvent(item);
    assert.equal(ev.kind, "system");
    assert.equal(ev.subtype, CHAT_DELIVERABLE_EVENT_SUBTYPE);
    assert.deepEqual(parseChatDeliverableEvent(ev), item);
  }

  // Tampered transcript event pointing to ~/.ssh/id_rsa must fail validation.
  const tamperedEvent = {
    kind: "system",
    subtype: CHAT_DELIVERABLE_EVENT_SUBTYPE,
    text: JSON.stringify({
      type: "chat_deliverable",
      version: 1,
      item: { ...fileItem, path: "~/.ssh/id_rsa", fileName: "id_rsa" },
    }),
  };
  assert.equal(parseChatDeliverableEvent(tamperedEvent), null);

  // Whitelist check enforces session isolation and token format.
  assert.equal(
    isDeliverableWhitelisted(
      { sessionKey: "codex:sess-1", token: VALID_TOKEN, realPath: "/workspace/demo/report.pdf" },
      { sessionKey: "codex:sess-1", token: VALID_TOKEN },
    ),
    true,
  );
  assert.equal(
    isDeliverableWhitelisted(
      { sessionKey: "codex:sess-1", token: VALID_TOKEN, realPath: "/workspace/demo/report.pdf" },
      { sessionKey: "codex:sess-2", token: VALID_TOKEN },
    ),
    false,
  );
  assert.equal(
    buildDeliverableHttpUrl("http://127.0.0.1:4321/", fileItem, { download: true }),
    `http://127.0.0.1:4321/v1/deliverables/file/${VALID_TOKEN}?session=codex%3Asess-1&download=1`,
  );
  assert.equal(inferDeliverableMime("chart.png", "photo"), "image/png");
  assert.equal(inferDeliverableMime("notes.txt", "photo"), "application/octet-stream");
});

test("micro-widget sandbox forbids allow-same-origin, injects Light/Dark CSS variables, and clamps heights", () => {
  assert.equal(CHAT_DELIVERABLE_WIDGET_SANDBOX, "allow-scripts");
  assert.equal(CHAT_DELIVERABLE_WIDGET_SANDBOX.includes("allow-same-origin"), false);

  const lightVars = buildWidgetThemeCssVars("light");
  const darkVars = buildWidgetThemeCssVars("dark");
  assert.equal(lightVars["--page"], CHAT_WIDGET_THEME_LIGHT.page);
  assert.equal(darkVars["--page"], CHAT_WIDGET_THEME_DARK.page);
  assert.notEqual(lightVars["--surface"], darkVars["--surface"]);
  assert.notEqual(lightVars["--ink"], darkVars["--ink"]);

  const darkDoc = buildSandboxedWidgetSrcdoc({
    widgetId: "w-1",
    nonce: "nonce-abc",
    html: "<div class=\"box\">hello</div>",
    mode: "dark",
    allowPromptBridge: true,
  });
  assert.ok(darkDoc.includes('data-theme="dark"'));
  assert.ok(darkDoc.includes(`--primary: ${CHAT_WIDGET_THEME_DARK.primary};`));
  assert.ok(darkDoc.includes("default-src 'none'"));
  assert.ok(darkDoc.includes("connect-src 'none'"));
  assert.ok(darkDoc.includes("ResizeObserver"));
  assert.ok(darkDoc.includes("pocketSendPrompt"));

  assert.equal(clampWidgetHeightPx(10), CHAT_DELIVERABLE_LIMITS.minWidgetHeightPx);
  assert.equal(clampWidgetHeightPx(99999), CHAT_DELIVERABLE_LIMITS.maxWidgetHeightPx);
  assert.equal(clampWidgetHeightPx(340), 340);
});

test("pocketSendPrompt redacts password, token, secret, and api_key in structured fields and inline text", () => {
  const res = sanitizeWidgetPromptPayload(
    "Connect using api_key=demo_live_key_9999999999999999 and password: my-secret-pass-value and Bearer eyJhbGciOiJIUzI1NiJ9.payload",
    {
      host: "pocket.example.com",
      username: "alice",
      password: "super-secret-password",
      nested: {
        api_key: "key-12345",
        refresh_token: "tok-99999",
        client_secret: "sec-77777",
        region: "hk",
      },
    },
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.text.includes("super-secret-password"), false);
  assert.equal(res.text.includes("my-secret-pass-value"), false);
  assert.equal(res.text.includes("demo_live_key_9999999999999999"), false);
  assert.equal(res.text.includes("key-12345"), false);
  assert.equal(res.text.includes("tok-99999"), false);
  assert.equal(res.text.includes("sec-77777"), false);
  assert.equal(res.text.includes("eyJhbGciOiJIUzI1NiJ9"), false);
  assert.ok(res.text.includes(WIDGET_REDACTED_PLACEHOLDER));
  assert.ok(res.text.includes("pocket.example.com"));
  assert.ok(res.text.includes("alice"));
  assert.ok(res.redactedFields.includes("password"));
  assert.ok(res.redactedFields.includes("nested.api_key"));
  assert.ok(res.redactedFields.includes("nested.refresh_token"));
  assert.ok(res.redactedFields.includes("nested.client_secret"));
});

test("widget postMessage parser enforces namespace, widgetId, nonce, and clamped bounds", () => {
  assert.deepEqual(
    parseWidgetBridgeMessage(
      { namespace: CHAT_DELIVERABLE_BRIDGE_NAMESPACE, widgetId: "w-1", nonce: "n-1", type: "resize", height: 5000 },
      "w-1",
      "n-1",
    ),
    { type: "resize", height: CHAT_DELIVERABLE_LIMITS.maxWidgetHeightPx },
  );
  assert.equal(
    parseWidgetBridgeMessage(
      { namespace: CHAT_DELIVERABLE_BRIDGE_NAMESPACE, widgetId: "w-1", nonce: "wrong", type: "resize", height: 240 },
      "w-1",
      "n-1",
    ),
    null,
  );
  assert.equal(
    parseWidgetBridgeMessage(
      { namespace: "other.ns", widgetId: "w-1", nonce: "n-1", type: "send_prompt", prompt: "hi" },
      "w-1",
      "n-1",
    ),
    null,
  );
});

test("touch CSS rewriter handles complex selectors, CSS nesting, attribute strings, and comments without breaking CSS", () => {
  const input = [
    ".card { color: var(--ink); }",
    ".btn, .btn:hover { background: var(--accent-soft); }",
    ".btn:is(.a, .b):hover { color: red; }",
    ".nested { color: black; &:hover { color: pink; } }",
    '[data-tip="a:hover"] { color: blue; }',
    "/* comment with ; and { :hover } inside */ .clean:hover { opacity: 0.9; }",
    ".row:hover .label { opacity: 1; }",
    "@media (hover: hover) { .already:hover { color: red; } }",
    "@keyframes pulse { 0% { opacity: 0.5; } 100% { opacity: 1; } }",
  ].join("\n");

  const out = rewriteHoverForTouchCss(input);
  assert.ok(out.includes(".btn { background: var(--accent-soft); }"));
  assert.ok(out.includes("@media (hover: hover) { .btn:hover { background: var(--accent-soft); } }"));
  // Functional pseudo-class commas must NOT be split.
  assert.ok(out.includes("@media (hover: hover) { .btn:is(.a, .b):hover { color: red; } }"));
  assert.equal(out.includes(".btn:is(.a {"), false);
  // CSS nesting `&:hover` must be rewritten inside `@media (hover: hover)`.
  assert.ok(out.includes(".nested { color: black; @media (hover: hover) { &:hover { color: pink; } } }"));
  // Attribute string containing `:hover` must NOT be wrapped into `@media (hover: hover)`.
  assert.ok(out.includes('[data-tip="a:hover"] { color: blue; }'));
  assert.equal(/@media\s*\(hover:\s*hover\)\s*\{\s*\[data-tip="a:hover"\]/.test(out), false);
  // Comment containing `;` / `{` must not derail prelude scanning.
  assert.ok(out.includes("@media (hover: hover) { .clean:hover { opacity: 0.9; } }"));
  assert.ok(out.includes("@media (hover: hover) { .row:hover .label { opacity: 1; } }"));
  assert.ok(out.includes("@keyframes pulse"));
  assert.equal(/@media\s*\(hover:\s*hover\)\s*\{\s*@media\s*\(hover:\s*hover\)/i.test(out), false);
});
