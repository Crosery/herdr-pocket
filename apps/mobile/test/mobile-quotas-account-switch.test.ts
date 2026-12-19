import assert from "node:assert/strict";
import test from "node:test";
import type { RegisteredAccountView } from "@herdr-pocket/protocol";

const HOOK_KEY = "__hp_mobile_quotas_account_switch_hook__";
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve?: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (s: string, c?: { parentURL?: string }) => unknown,
    ) => unknown;
  }) => void;
}

const fsSpec = "node:fs";
const urlSpec = "node:url";
const { existsSync, readFileSync } = (await import(fsSpec)) as {
  existsSync: (p: string) => boolean;
  readFileSync: (path: URL, encoding: "utf8") => string;
};
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

async function ensureProtocolHook(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;
  const modSpec = "node:module";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

await ensureProtocolHook();

const { aggregateMultiHostQuotas, partitionQuotaAccounts } = (await import(
  "@herdr-pocket/protocol"
)) as typeof import("@herdr-pocket/protocol");
const {
  formatMobileAccountQuotaMeta,
  groupRegisteredAccountsForMobile,
  resolveMobileManagedProvider,
} = (await import("../src/lib/mobileAccountRegistryModel.ts")) as typeof import("../src/lib/mobileAccountRegistryModel.ts");

const EMOJI_RE = /\p{Extended_Pictographic}/u;

test("Track 7 Mobile: resolveMobileManagedProvider, groupRegisteredAccountsForMobile & formatMobileAccountQuotaMeta", () => {
  assert.equal(resolveMobileManagedProvider("google", "agy"), "google");
  assert.equal(resolveMobileManagedProvider("openai", "codex"), "codex");
  assert.equal(resolveMobileManagedProvider("claude", "claude"), "claude");
  assert.equal(resolveMobileManagedProvider("copilot", "copilot"), null);

  const nowMs = Date.UTC(2026, 11, 19, 15, 0, 0);
  const list: RegisteredAccountView[] = [
    {
      id: "g2",
      provider: "google",
      accountKey: "gggggggggggg0002",
      label: "Gemini 备号",
      maskedEmail: "wo***@example.com",
      isActive: false,
      switchable: true,
      status: "cooldown",
      primaryRemainPct: 0,
      primaryResetAt: nowMs + 90 * 60_000,
      lastSeenAt: nowMs - 10_000,
    },
    {
      id: "g1",
      provider: "google",
      accountKey: "gggggggggggg0001",
      label: "Gemini 主号",
      maskedEmail: "ag***@example.com",
      isActive: true,
      switchable: true,
      status: "ok",
      primaryRemainPct: 95,
      primaryResetAt: nowMs + 240 * 60_000,
      lastSeenAt: nowMs - 5_000,
    },
  ];

  const grouped = groupRegisteredAccountsForMobile(list);
  const googleList = grouped.get("google") ?? [];
  assert.deepEqual(
    googleList.map((a) => a.id),
    ["g1", "g2"],
    "active account must always sort first",
  );

  const standbyMeta = formatMobileAccountQuotaMeta(googleList[1]!, nowMs);
  assert.equal(standbyMeta.remainLabel, "已用完");
  assert.equal(standbyMeta.resetLabel, "1h30m 后重置");
});

test("Track 7 Mobile: MobileQuotasModal.tsx & mock.ts enforce primary Gemini focus, folded expired drawer & zero emoji", () => {
  const modalSrc = readFileSync(new URL("../src/components/MobileQuotasModal.tsx", import.meta.url), "utf8");
  const mockSrc = readFileSync(new URL("../src/lib/mock.ts", import.meta.url), "utf8");

  const strippedModalSrc = modalSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.equal(EMOJI_RE.test(modalSrc), false, "MobileQuotasModal.tsx must contain zero emoji");
  assert.equal(/<select\b|window\.confirm\s*\(/.test(strippedModalSrc), false);
  assert.ok(modalSrc.includes("aggregateMultiHostQuotas"));
  assert.ok(modalSrc.includes("partitionQuotaAccounts"));
  assert.ok(modalSrc.includes("useMobileAccountRegistry"));
  assert.ok(modalSrc.includes("secondaryBars"));
  assert.ok(mockSrc.includes('case "accounts.list"'));
  assert.ok(mockSrc.includes('case "accounts.capture"'));
  assert.ok(mockSrc.includes('case "accounts.switch"'));
  assert.ok(mockSrc.includes('case "accounts.remove"'));

  const agg = aggregateMultiHostQuotas([
    {
      hostId: "h1",
      hostName: "MacBook",
      quotas: [
        {
          provider: "google-antigravity",
          source: "agy",
          originProvider: "antigravity",
          focusTier: "primary",
          label: "Gemini Models",
          usedPct: 5,
        },
        {
          provider: "antigravity-claude",
          source: "agy",
          originProvider: "antigravity",
          focusTier: "secondary",
          label: "Claude and GPT Models",
          usedPct: 100,
        },
      ],
      accounts: [
        { id: "a1", provider: "google", source: "agy", status: "ok", quotaCount: 1 },
        { id: "a2", provider: "minimax", source: "minimax", status: "expired", quotaCount: 0 },
        { id: "a3", provider: "opencode", source: "opencode", status: "no_quota_api", quotaCount: 0 },
      ],
    },
  ]);
  assert.equal(agg.alerts.length, 0);
  assert.equal(agg.groups[0]?.bars.length, 1);
  assert.equal(agg.groups[0]?.secondaryBars?.length, 1);
  const part = partitionQuotaAccounts(agg.accounts);
  assert.equal(part.primary.length, 1);
  assert.equal(part.folded.length, 2);
});
