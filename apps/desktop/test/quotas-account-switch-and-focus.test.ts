import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import {
  aggregateMultiHostQuotas,
  assertZeroSecretRegisteredAccountView,
  partitionQuotaAccounts,
  type AccountsListResult,
  type AccountSwitchResult,
  type HostQuotasResult,
} from "@herdr-pocket/protocol";
import { mockApi } from "../src/lib/mock.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = join(__dirname, "..");

const EMOJI_RE = /\p{Extended_Pictographic}/u;

describe("Track 7 Desktop: Multi-Account Switch, Primary Quota Focus & Folded Credentials", () => {
  test("mockApi accounts.list / capture / switch / remove stay synchronized with host.quotas and focus Gemini primary", async () => {
    const listed = (await mockApi.call("dev-mac", "accounts.list", {})) as AccountsListResult;
    assert.ok(listed.accounts.length >= 6, "demo host must expose multi-account sets across claude/codex/google");
    for (const acct of listed.accounts) {
      const audit = assertZeroSecretRegisteredAccountView(acct);
      assert.deepEqual(audit.violations, [], `mock account leaked secret: ${audit.violations.join("; ")}`);
    }

    // Verify Gemini primary focus + exhausted Claude/GPT secondary non-alerting in mock host.quotas
    const quotasBefore = (await mockApi.call("dev-mac", "host.quotas", {})) as HostQuotasResult;
    const aggBefore = aggregateMultiHostQuotas([
      {
        hostId: "dev-mac",
        hostName: "workstation",
        quotas: quotasBefore.quotas,
        accounts: quotasBefore.accounts,
        updatedAt: quotasBefore.updatedAt,
        sources: quotasBefore.sources,
      },
    ]);

    const agyGroup = aggBefore.groups.find((g) => g.id === "agy");
    assert.ok(agyGroup, "Antigravity group must exist");
    assert.ok(agyGroup.bars.every((b) => /gemini/i.test(b.label)), "default Antigravity primary bars must focus strictly on Gemini");
    assert.equal(agyGroup.secondaryBars?.length, 2, "Antigravity Claude/GPT buckets must fold into secondaryBars");
    assert.equal(
      aggBefore.alerts.some((a) => /claude\/gpt/i.test(a.windowLabel)),
      false,
      "exhausted secondary 7d · Claude/GPT must never emit a default alert",
    );

    // Verify expired & no-live-quota API keys partition into folded drawer
    const part = partitionQuotaAccounts(aggBefore.accounts);
    assert.ok(part.primary.length >= 4, "active OAuth subscriptions stay in primary section");
    assert.equal(part.folded.length, 5, "MiniMax/DeepSeek/OpenRouter expired + OpenCode/Ollama-cloud no-quota fold into drawer");
    assert.match(part.foldedSummaryLabel, /已过期与无实时额度凭据（5 项：3 已过期 · 2 暂无实时额度）/);

    // Switch Codex to standby backup account (88% remaining) and verify live quota updates immediately!
    const standbyCodex = listed.accounts.find((a) => a.provider === "codex" && !a.isActive);
    assert.ok(standbyCodex, "standby codex account must exist");
    const switched = (await mockApi.call("dev-mac", "accounts.switch", {
      provider: "codex",
      accountId: standbyCodex.id,
    })) as AccountSwitchResult;
    assert.equal(switched.ok, true);
    assert.equal(switched.activeAccountId, standbyCodex.id);

    const quotasAfter = (await mockApi.call("dev-mac", "host.quotas", {})) as HostQuotasResult;
    const codex5hAfter = quotasAfter.quotas.find((b) => b.source === "codex" && b.windowMinutes === 300);
    assert.ok(codex5hAfter);
    assert.equal(codex5hAfter.account, standbyCodex.maskedEmail);
    assert.equal(100 - codex5hAfter.usedPct, standbyCodex.primaryRemainPct);

    // Capture current accounts works cleanly
    const captured = await mockApi.call("dev-mac", "accounts.capture", { provider: "codex" });
    assert.equal(captured.captured.length, 1);
  });

  test("QuotasPane.tsx & settings-frame.css enforce Pocket primitives, zero emoji, zero :has(, and reversible drawers", () => {
    const paneSrc = readFileSync(join(DESKTOP_ROOT, "src/views/settings/QuotasPane.tsx"), "utf8");
    const cssSrc = readFileSync(join(DESKTOP_ROOT, "src/styles/settings-frame.css"), "utf8");

    const quotasCssSlice = cssSrc.slice(cssSrc.indexOf(".sf-quotas-pane"));
    assert.equal(EMOJI_RE.test(paneSrc), false, "QuotasPane.tsx must contain zero emoji");
    assert.equal(/<select\b|<option\b|type=["']checkbox["']|window\.confirm\s*\(/.test(paneSrc), false);
    assert.equal(quotasCssSlice.includes(":has("), false, "QuotasPane CSS section must never use :has(");
    assert.equal(paneSrc.includes("<PocketModal"), false, "QuotasPane must use inline row confirmation (zero modal-on-modal)");
    assert.ok(paneSrc.includes('data-testid="quotas-inline-remove-confirm"'), "remove confirmation must render inline inside the account row");
    assert.ok(paneSrc.includes("partitionQuotaAccounts"), "QuotasPane must partition expired/no-quota accounts via partitionQuotaAccounts");
    assert.ok(paneSrc.includes('data-testid="quotas-folded-accounts-toggle"'));
    assert.ok(paneSrc.includes('data-testid="quotas-secondary-toggle"'));
    assert.ok(paneSrc.includes('data-testid="quotas-switch-account-btn"'));
  });
});
