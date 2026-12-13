import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { aggregateMultiHostQuotas, groupHostQuotasForStatusBar, type AgentQuotaBar } from "@herdr-pocket/protocol";

describe("Quota stale indicator propagation from AgentQuotaBar to StatusQuotaStrip", () => {
  test("groupHostQuotasForStatusBar and aggregateMultiHostQuotas preserve stale:true on retained bars and groups", () => {
    const staleBars: Array<AgentQuotaBar & { stale?: boolean }> = [
      { provider: "codex", label: "5h", usedPct: 45, resetAt: Date.now() + 3_600_000, stale: true },
      { provider: "codex", label: "周", usedPct: 6, resetAt: Date.now() + 86_400_000 * 5, stale: true },
    ];
    const single = groupHostQuotasForStatusBar(staleBars);
    assert.equal(single.length, 1);
    assert.equal(single[0]?.stale, true);
    assert.equal(single[0]?.bars.every((b) => b.stale === true), true);

    const multi = aggregateMultiHostQuotas([
      { hostId: "h1", hostName: "MacBook", quotas: staleBars, updatedAt: Date.now() },
    ]);
    assert.equal(multi.groups.length, 1);
    assert.equal(multi.groups[0]?.stale, true);
    assert.equal(multi.groups[0]?.bars.length, 2);
    assert.equal(multi.groups[0]?.bars.every((b) => b.stale === true), true);

    const freshBars: AgentQuotaBar[] = [
      { provider: "codex", label: "5h", usedPct: 45, resetAt: Date.now() + 3_600_000 },
    ];
    const freshMulti = aggregateMultiHostQuotas([
      { hostId: "h1", hostName: "MacBook", quotas: freshBars, updatedAt: Date.now() },
    ]);
    assert.equal(freshMulti.groups[0]?.stale, undefined);

    const stripSrc = readFileSync(new URL("../src/components/StatusQuotaStrip.tsx", import.meta.url), "utf8");
    assert.match(stripSrc, /上次成功读取（缓存）/, "stale overlay must display 上次成功读取（缓存） instead of 刚刚");
    assert.match(stripSrc, /data-testid="qov-stale-badge"/, "stale provider card must show compact 缓存 badge");
  });
});
