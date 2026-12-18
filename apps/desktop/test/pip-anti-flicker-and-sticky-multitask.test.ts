import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  orderFloatingPipSpacePills,
  resolveStickyFloatingPipItem,
} from "../src/lib/aiBrowserPip";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

interface FakePipItem {
  id: string;
  ownership: "agentWorking" | "agentHandoff" | "user";
  createdAt?: number;
  updatedAt: number;
}

describe("Top-right AI Browser Floating PiP anti-flicker sticky selection & stable pill ordering", () => {
  test("PBT (300 runs): concurrent agentWorking spaces updating out of order NEVER flip-flop activeItem or scramble #1/#2 pill positions, while urgent agentHandoff immediately surfaces", () => {
    const seqGen = makeGen((rng) => {
      const steps = rng.int(4, 18);
      const useCreatedAt = rng.bool();
      const ticks: Array<{ winnerId: string; handoffId: string | null }> = [];
      for (let i = 0; i < steps; i++) {
        ticks.push({
          winnerId: rng.pick(["ptl-game", "ptl-morning-brief", "ptl-research"]),
          handoffId: rng.int(0, 5) === 0 ? rng.pick(["ptl-game", "ptl-morning-brief", "ptl-research"]) : null,
        });
      }
      return { value: { useCreatedAt, ticks }, children: () => [] };
    });

    assertProperty(
      seqGen,
      ({ useCreatedAt, ticks }) => {
        const firstSeen = new Map<string, number>();
        const seqRef = { next: 0 };
        let prevActiveId: string | null = "ptl-game";

        const baseIds = ["ptl-game", "ptl-morning-brief", "ptl-research"];
        if (!useCreatedAt) {
          // Seed initial arrival order when createdAt is omitted
          orderFloatingPipSpacePills(
            baseIds.map((id, idx) => ({ id, ownership: "agentWorking" as const, updatedAt: idx })),
            firstSeen,
            seqRef,
          );
        }
        for (let t = 0; t < ticks.length; t++) {
          const tick = ticks[t]!;
          const rawSortedByUpdated: FakePipItem[] = baseIds
            .map((id, idx) => ({
              id,
              ownership: (tick.handoffId === id ? "agentHandoff" : "agentWorking") as FakePipItem["ownership"],
              ...(useCreatedAt ? { createdAt: 500 + idx * 100 } : {}),
              updatedAt: id === tick.winnerId ? 10_000 + t * 10 : 1_000 + idx,
            }))
            .sort((a, b) => {
              const rankA = a.ownership === "agentHandoff" ? 0 : 1;
              const rankB = b.ownership === "agentHandoff" ? 0 : 1;
              return rankA - rankB || b.updatedAt - a.updatedAt;
            });

          const pills = orderFloatingPipSpacePills(rawSortedByUpdated, firstSeen, seqRef);
          assert.deepEqual(
            pills.map((p) => p.id),
            baseIds,
            "#1 / #2 / #3 space pills must keep deterministic arrival order regardless of updatedAt churn",
          );

          const active = resolveStickyFloatingPipItem(
            rawSortedByUpdated,
            prevActiveId,
            null,
            (it) => it.ownership,
          );
          assert.ok(active, "activeItem must resolve");

          if (tick.handoffId && tick.handoffId !== prevActiveId) {
            const prevItem = rawSortedByUpdated.find((x) => x.id === prevActiveId);
            if (prevItem?.ownership !== "agentHandoff") {
              assert.equal(
                active.id,
                tick.handoffId,
                "An urgent human-handoff space must immediately surface when current space is merely agentWorking",
              );
            }
          } else {
            assert.equal(
              active.id,
              prevActiveId,
              "Concurrent agentWorking updatedAt churn MUST NOT hijack or flip-flop the currently displayed PiP space",
            );
          }
          prevActiveId = active.id;
        }
      },
      { name: "sticky-pip-active-item-and-stable-pills", runs: 300 },
    );
  });
});
