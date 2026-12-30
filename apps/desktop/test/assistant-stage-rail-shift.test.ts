import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const appCss = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");
const callCss = readFileSync(new URL("../src/styles/assistant-call.css", import.meta.url), "utf8");
const viewTsx = readFileSync(new URL("../src/views/AssistantView.tsx", import.meta.url), "utf8");

describe("assistant stage rail layout: stationary top avatar + shifting lower chat/composer", () => {
  it("keeps the top avatar completely stationary while shifting only the lower chat and composer region", () => {
    // 1. AssistantView renders top avatar outside `.asst-stage-lower`, and wraps chat scroll + composer inside `.asst-stage-lower`.
    const avatarIdx = viewTsx.indexOf('<AssistantAvatarChooser variant="stage"');
    const lowerIdx = viewTsx.indexOf('className="asst-stage-lower"');
    const scrollIdx = viewTsx.indexOf("asst-chat-scroll");
    const composerIdx = viewTsx.indexOf('className="asst-composer-wrap"');
    assert.ok(avatarIdx > 0 && lowerIdx > avatarIdx, "top stage avatar must sit above .asst-stage-lower");
    assert.ok(scrollIdx > lowerIdx && composerIdx > scrollIdx, "chat scroll and composer must sit inside .asst-stage-lower");

    // 2. `.asst-stage-lower` is a full-width border-box flex column so padding-right smoothly centers its children left.
    assert.match(
      callCss,
      /\.asst-stage-lower\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*box-sizing:\s*border-box;/s,
    );

    // 3. `.v3-asst-center > .assistant-pane-root.is-full-stage` spans full stage width so padding-right
    //    never squeezes the 740px chat column or composer; `.v3-asst-body` stays at 0 so top avatar never shifts.
    assert.match(
      appCss,
      /\.is-centered-dot \.v3-asst-center > \.assistant-pane-root\.is-full-stage\s*\{\s*max-width:\s*none;\s*\}/,
    );
    assert.match(
      appCss,
      /\.is-centered-dot \.v3-asst-body\.is-centered:not\(\.is-exclusive\)\s*\{\s*padding-right:\s*0;\s*\}/,
    );
    assert.match(
      appCss,
      /\.is-centered-dot \.v3-asst-body\.is-centered:not\(\.is-exclusive\) \.asst-stage-lower\s*\{[^}]*padding-right:\s*0;[^}]*transition:\s*padding-right 380ms/s,
    );
    assert.match(
      appCss,
      /\.is-centered-dot \.v3-asst-body\.is-centered:not\(\.is-exclusive\)\[data-rail="card"\] \.asst-stage-lower\s*\{\s*padding-right:\s*292px;\s*\}/,
    );
    assert.match(
      appCss,
      /\.is-centered-dot \.v3-asst-body\.is-centered:not\(\.is-exclusive\)\[data-rail="drawer"\] \.asst-stage-lower\s*\{\s*padding-right:\s*516px;\s*\}/,
    );
  });

  it("wires Feishu live status, manual App Secret + pairing code UI, and memory utilization controls cleanly", () => {
    const inlineSrc =
      readFileSync(new URL("../src/components/AssistantInlineWorkspace.tsx", import.meta.url), "utf8") +
      "\n" +
      readFileSync(new URL("../src/components/PhoneManagedConnection.tsx", import.meta.url), "utf8") +
      "\n" +
      readFileSync(new URL("../src/lib/phoneConnectionCatalog.ts", import.meta.url), "utf8");
    const memPaneSrc = readFileSync(new URL("../src/views/settings/AssistantMemoryPane.tsx", import.meta.url), "utf8");

    assert.match(inlineSrc, /长连接在线/);
    assert.match(inlineSrc, /待发配对码/);
    assert.match(inlineSrc, /需补全密钥|填写 App ID 与 App Secret|App Secret/);
    assert.match(inlineSrc, /social-feishu-pairing-box/);
    assert.match(inlineSrc, /social-feishu-appid-input|phone-manual-appid/);
    assert.match(inlineSrc, /social-feishu-secret-input|phone-manual-secret/);
    assert.match(inlineSrc, /social-feishu-connect-btn|phone-manual-submit/);
    assert.doesNotMatch(readFileSync(new URL("../src/components/AssistantInlineWorkspace.tsx", import.meta.url), "utf8"), /\/v1\//);

    assert.match(memPaneSrc, /data-testid="memory-utilization-bar"/);
    assert.match(memPaneSrc, /data-testid="memory-prune-stale-btn"/);
    assert.match(memPaneSrc, /长期沉淀/);
    assert.match(memPaneSrc, /临时动态/);
    assert.match(memPaneSrc, /曾被召回/);
  });
});
