import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { detectCodexOAuth, parseClaudeKeychainCredentialsJson } from "../src/usage.ts";
import { AccountRegistryManager } from "../src/accountRegistry.ts";

const NOW = Date.parse("2026-12-30T00:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;

function makeJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}

describe("t079 hostd quota identity extraction and separated reset/slot/429 axes", () => {
  it("detectCodexOAuth and parseClaudeKeychainCredentialsJson emit non-plaintext accountKey/workspaceKey separating same-mask emails and workspaces", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t079-usage-"));
    try {
      const writeCodex = (sub: string, email: string, workspaceId: string) => {
        const home = join(dir, sub);
        mkdirSync(home, { recursive: true });
        writeFileSync(join(home, "auth.json"), JSON.stringify({
          tokens: {
            access_token: makeJwt({ email, "https://api.openai.com/auth": { chatgpt_org_id: workspaceId, chatgpt_plan_type: "plus" } }),
            id_token: makeJwt({ email }),
          },
        }));
        return detectCodexOAuth(home);
      };

      const aStd = writeCodex("a-std", "member-a@pocket.example.com", "ws-standard");
      const bStd = writeCodex("b-std", "member-b@pocket.example.com", "ws-standard");
      const aSep = writeCodex("a-sep", "member-a@pocket.example.com", "ws-separate");
      assert.equal(aStd.accountLabel, "me***@pocket.example.com");
      assert.equal(bStd.accountLabel, "me***@pocket.example.com");
      assert.ok(aStd.accountKey && bStd.accountKey && aSep.accountKey);
      assert.notEqual(aStd.accountKey, bStd.accountKey);
      assert.notEqual(aStd.accountKey, aSep.accountKey);
      assert.notEqual(aStd.workspaceKey, aSep.workspaceKey);
      assert.equal(aStd.accountKey.includes("member-a"), false);

      const clA = parseClaudeKeychainCredentialsJson(JSON.stringify({ claudeAiOauth: { accessToken: "tok-a", email: "member-a@pocket.example.com", organizationUuid: "org-1" } }));
      const clB = parseClaudeKeychainCredentialsJson(JSON.stringify({ claudeAiOauth: { accessToken: "tok-b", email: "member-b@pocket.example.com", organizationUuid: "org-1" } }));
      const clA2 = parseClaudeKeychainCredentialsJson(JSON.stringify({ claudeAiOauth: { accessToken: "tok-a2", email: "member-a@pocket.example.com", organizationUuid: "org-2" } }));
      assert.ok(clA.accountKey && clB.accountKey && clA2.accountKey);
      assert.notEqual(clA.accountKey, clB.accountKey);
      assert.notEqual(clA.accountKey, clA2.accountKey);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("AccountRegistryManager separates retryAfterUntilMs from primaryResetAt and never promises switching when slot is missing or active", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t079-reg-"));
    try {
      const mgr = new AccountRegistryManager({
        vaultRoot: join(dir, "accounts"),
        hostId: () => "host-a",
        hostName: () => "电脑A",
        now: () => NOW,
      });
      const internal = mgr as unknown as {
        toView: (rec: Record<string, unknown>, activeId?: string) => {
          switchable: boolean;
          slotAvailable?: boolean;
          resetElapsed?: boolean;
          primaryResetAt?: number;
          retryAfterUntilMs?: number;
          statusNote?: string;
        };
      };

      // 1. Active 429 retryAfterUntilMs must NOT overwrite primaryResetAt
      const limitedView = internal.toView({
        id: "slot-rl", provider: "codex", accountKey: "a".repeat(16), label: "备用限流",
        status: "cooldown", statusNote: "额度接口限流中，已暂停待命探测",
        primaryRemainPct: 80, retryAfterUntilMs: NOW + 5 * MIN, lastSeenAt: NOW - MIN,
      });
      assert.equal(limitedView.retryAfterUntilMs, NOW + 5 * MIN);
      assert.equal(limitedView.primaryResetAt, undefined);

      // 2. Post-reset without vault slot must NOT promise 可切换
      const missingSlotPost = internal.toView({
        id: "slot-missing", provider: "codex", accountKey: "b".repeat(16), label: "缺槽号",
        status: "cooldown", primaryRemainPct: 0, primaryResetAt: NOW - HOUR, lastSeenAt: NOW - 2 * HOUR,
        quotaBars: [{ provider: "openai", source: "codex", label: "5h", usedPct: 100, resetAt: NOW - HOUR, windowMinutes: 300 }],
      });
      assert.equal(missingSlotPost.switchable, false);
      assert.equal(missingSlotPost.slotAvailable, false);
      assert.equal(missingSlotPost.resetElapsed, true);
      assert.equal(/可切换/.test(missingSlotPost.statusNote ?? ""), false);

      // 3. Post-reset active account must NOT promise 可切换
      const activePost = internal.toView({
        id: "slot-active", provider: "codex", accountKey: "c".repeat(16), label: "当前号",
        status: "cooldown", primaryRemainPct: 0, primaryResetAt: NOW - HOUR, lastSeenAt: NOW - 2 * HOUR,
      }, "slot-active");
      assert.equal(activePost.resetElapsed, true);
      assert.equal(/可切换/.test(activePost.statusNote ?? ""), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
