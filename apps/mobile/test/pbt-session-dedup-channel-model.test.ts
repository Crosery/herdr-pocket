import assert from "node:assert/strict";
import test from "node:test";
import { assertModel, assertProperty, gen, type ModelCommand } from "../../../tests/_pbt.ts";
import type { MobileSessionState, MobileSessionTransitionInput } from "../src/lib/chatSessionState.ts";
import type { MobileConvRowLike } from "../src/lib/mobileChatDedup.ts";
import type { PendingSend } from "../src/lib/store.ts";
import type { GithubReleaseListItem } from "../src/lib/updateChannel.ts";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobilePbtProtocolHook";

async function ensureMobileProtocolHook(): Promise<void> {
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
      return nextResolve(specifier, context);
    },
  });
}

await ensureMobileProtocolHook();

const { compareVersions, isPrereleaseVersion } = await import("@herdr-pocket/protocol");
const {
  selectAndroidReleaseFromGithubList,
  shouldAcceptMobilePushNotification,
  shouldShowMobileAutoPrompt,
} = await import("../src/lib/updateChannel.ts");
const {
  canMatchPendingCandidateRow,
  reconcileMobilePendingSends,
} = await import("../src/lib/mobileChatDedup.ts");
const {
  createInitialMobileSessionState,
  resolveMobileNotFoundAction,
  resolveMobileQuerySessionSync,
  resolveMobileSessionTransition,
  safeDecodeAgentKey,
} = await import("../src/lib/chatSessionState.ts");

test("INV-10b: Mobile update channel strictly isolates stable users from drafts & prereleases and picks SemVer max regardless of listing order", () => {
  const releaseGen = gen
    .record({
      version: gen.semver({ allowHugeIds: false, allowBuildMeta: false, allowLeadingV: false }),
      draft: gen.bool(0.15),
      prereleaseFlag: gen.bool(0.3),
      tagHasV: gen.bool(0.7),
      mismatchTagPrerelease: gen.bool(0.15),
    })
    .map<GithubReleaseListItem>((r) => {
      const tagVer = r.mismatchTagPrerelease && !r.version.includes("-") ? `${r.version}-beta.1` : r.version;
      return {
        draft: r.draft,
        prerelease: r.prereleaseFlag,
        tag_name: r.tagHasV ? `v${tagVer}` : tagVer,
        html_url: `https://github.com/Crosery/herdr-pocket/releases/tag/v${tagVer}`,
        body: `Release ${tagVer}`,
        assets: [
          {
            name: `herdr-pocket-${r.version}-android-arm64.apk`,
            browser_download_url: `https://github.com/Crosery/herdr-pocket/releases/download/v${tagVer}/herdr-pocket-${r.version}-android-arm64.apk`,
            size: 50_000_000,
          },
        ],
      };
    });

  assertProperty(
    gen.record({
      list: gen.array(releaseGen, { minLength: 0, maxLength: 10 }),
      currentVersion: gen.constantFrom("0.3.30", "0.3.37-beta.1", "1.0.0"),
    }),
    ({ list, currentVersion }) => {
      // 1. Stable channel NEVER selects draft, prerelease flag, -beta/-rc/-alpha version, or mismatched prerelease tag!
      const stablePick = selectAndroidReleaseFromGithubList(list, "stable");
      if (stablePick) {
        assert.equal(stablePick.prerelease, false);
        assert.equal(isPrereleaseVersion(stablePick.version), false);
        assert.equal(stablePick.page.includes("-beta"), false);
        assert.equal(stablePick.page.includes("-alpha"), false);
        assert.equal(stablePick.page.includes("-rc"), false);
      }

      // 2. Stable selection is permutation-invariant (reversed list yields identical max version)
      const reversedStable = selectAndroidReleaseFromGithubList([...list].reverse(), "stable");
      assert.equal(reversedStable?.version, stablePick?.version);

      // 3. Beta channel picks strict SemVer maximum across non-draft candidates (order-invariant)
      const betaPick = selectAndroidReleaseFromGithubList(list, "beta");
      const reversedBeta = selectAndroidReleaseFromGithubList([...list].reverse(), "beta");
      assert.equal(reversedBeta?.version, betaPick?.version);
      if (betaPick && stablePick) {
        assert.ok(compareVersions(betaPick.version, stablePick.version) >= 0);
      }

      // 4. Auto-prompt gate: autoPromptEnabled=false NEVER prompts; stable NEVER auto-prompts prerelease
      if (betaPick) {
        assert.equal(
          shouldShowMobileAutoPrompt({
            release: betaPick,
            phase: "available",
            promptedVersion: null,
            channel: "beta",
            currentVersion,
            autoPromptEnabled: false,
          }),
          false,
        );
        if (betaPick.prerelease) {
          assert.equal(
            shouldShowMobileAutoPrompt({
              release: betaPick,
              phase: "available",
              promptedVersion: null,
              channel: "stable",
              currentVersion,
              autoPromptEnabled: true,
            }),
            false,
          );
          if (isPrereleaseVersion(betaPick.version)) {
            assert.equal(
              shouldAcceptMobilePushNotification({
                version: betaPick.version,
                currentVersion,
                channel: "stable",
              }),
              false,
            );
          }
        }
      }
      for (const item of list) {
        if (item.tag_name && isPrereleaseVersion(item.tag_name)) {
          assert.equal(
            shouldAcceptMobilePushNotification({
              version: item.tag_name,
              currentVersion,
              channel: "stable",
            }),
            false,
          );
        }
      }
    },
    {
      name: "INV-10b-mobile-prerelease-isolation",
      seed: 10201,
      runs: 160,
      classify: ({ list }) => (list.some((r) => r.prerelease || (r.tag_name ?? "").includes("-")) ? "has_pre" : "stable_only"),
      coverage: { has_pre: 50 },
    },
  );
});

test("INV-13: Mobile causal watermark dedup is strictly invariant to +/-365d clock skew and never double-claims identical rows", () => {
  const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;
  const BASE_HOST_TS = Date.parse("2026-12-17T08:00:00Z");

  assertProperty(
    gen.record({
      clockSkewMs: gen.int(-ONE_YEAR_MS, ONE_YEAR_MS),
      watermarkKind: gen.constantFrom<"baselinePos" | "baselineEventId" | "baselineIds">("baselinePos", "baselineEventId", "baselineIds"),
      promptText: gen.constantFrom("继续推进任务", "请修复这个测试", "帮我查看构建日志", "run verify now"),
    }),
    ({ clockSkewMs, watermarkKind, promptText }) => {
      const phoneNow = BASE_HOST_TS + clockSkewMs;
      const rows: MobileConvRowLike[] = [
        // Historical user row with IDENTICAL text before watermark -> MUST NEVER be matched!
        { type: "user", id: "ev_old_1", text: promptText, ts: BASE_HOST_TS - 60_000, pos: "100" },
        { type: "assistant", id: "ev_old_2", text: "好的，上轮已处理。", ts: BASE_HOST_TS - 55_000, pos: "200" },
        // Post-send user row -> MUST match 1-to-1 regardless of ±365d phone clock skew!
        { type: "user", id: "ev_new_3", text: promptText, ts: BASE_HOST_TS + 5_000, pos: "300" },
      ];

      const send: PendingSend = {
        id: "send_1",
        text: promptText,
        ts: phoneNow,
        state: "sent",
        sentAt: phoneNow,
        ...(watermarkKind === "baselinePos" ? { baselinePos: 200 } : {}),
        ...(watermarkKind === "baselineEventId" ? { baselineEventId: "ev_old_2" } : {}),
        ...(watermarkKind === "baselineIds" ? { baselineIds: ["ev_old_1", "ev_old_2"] } : {}),
      };

      // Candidate check MUST reject historical row 0 and accept post-send row 2
      const baseSet = send.baselineIds ? new Set(send.baselineIds) : undefined;
      const lastBaseIdx = baseSet ? 1 : -1;
      assert.equal(
        canMatchPendingCandidateRow({
          send,
          rows,
          rowIdx: 0,
          baselineSet: baseSet,
          lastBaselineIdx: lastBaseIdx,
          inferredSkewMs: 0,
        }),
        false,
        `historical row 0 must NEVER match under ${watermarkKind} with skew=${clockSkewMs}ms`,
      );
      assert.equal(
        canMatchPendingCandidateRow({
          send,
          rows,
          rowIdx: 2,
          baselineSet: baseSet,
          lastBaselineIdx: lastBaseIdx,
          inferredSkewMs: 0,
        }),
        true,
        `post-send row 2 MUST match under ${watermarkKind} with skew=${clockSkewMs}ms`,
      );

      // Full reconciliation matches ev_new_3 with ZERO duplicate bubbles in `shown`
      const followed = reconcileMobilePendingSends([send], rows, { status: "working" }, phoneNow + 1000);
      assert.equal(followed.shown.length, 0, `expected 0 duplicate bubbles in shown under skew=${clockSkewMs}ms`);
      assert.equal(followed.echoes.get("ev_new_3")?.id, "send_1");
      assert.equal(followed.echoes.has("ev_old_1"), false);
    },
    {
      name: "INV-13a-causal-watermark-clock-skew-invariance",
      seed: 13001,
      runs: 150,
      examples: [
        { clockSkewMs: -ONE_YEAR_MS, watermarkKind: "baselinePos", promptText: "继续推进任务" },
        { clockSkewMs: ONE_YEAR_MS, watermarkKind: "baselineIds", promptText: "继续推进任务" },
        { clockSkewMs: -86_400_000, watermarkKind: "baselineEventId", promptText: "继续推进任务" },
      ],
      classify: ({ watermarkKind }) => watermarkKind,
      coverage: { baselinePos: 20, baselineEventId: 20, baselineIds: 20 },
    },
  );

  // Duplicate identical consecutive sends ("继续" x2) must NEVER double-claim a single persisted user row!
  const now = BASE_HOST_TS;
  const dupSends: PendingSend[] = [
    { id: "s1", text: "继续", ts: now, state: "sent", sentAt: now, baselinePos: 10 },
    { id: "s2", text: "继续", ts: now + 500, state: "sent", sentAt: now + 500, baselinePos: 10 },
  ];
  const singleRow: MobileConvRowLike[] = [{ type: "user", id: "u1", text: "继续", ts: now + 100, pos: "20" }];
  const res = reconcileMobilePendingSends(dupSends, singleRow, { status: "working" }, now + 1000);
  assert.equal(res.echoes.size, 1);
  assert.equal(res.shown.length, 1, "second identical send must stay shown until its own persisted row arrives");
});

test("INV-14: Mobile session transition model is strictly idempotent, suppresses stale cache for stopped/exited agents, and safeDecodeAgentKey is total", () => {
  interface SessModel {
    state: MobileSessionState;
    ended: boolean;
    cleared: boolean;
  }

  type SessCmd = ModelCommand<SessModel, SessModel, MobileSessionTransitionInput>;

  const inputGen: ReturnType<typeof gen.record<{
    agentKey: ReturnType<typeof gen.constantFrom<string>>;
    agentSessionKey: ReturnType<typeof gen.option<string>>;
    program: ReturnType<typeof gen.option<string>>;
    exitedToShell: ReturnType<typeof gen.bool>;
    sessionClearedAt: ReturnType<typeof gen.option<number>>;
  }>> = gen.record({
    agentKey: gen.constantFrom("host1/hc:a1", "host1/hc:a2"),
    agentSessionKey: gen.option(gen.constantFrom("claude:s1", "claude:s2", "codex:s3"), 0.35),
    program: gen.option(gen.constantFrom("claude", "codex", "shell", "pid:1234"), 0.25),
    exitedToShell: gen.bool(0.3),
    sessionClearedAt: gen.option(gen.constantFrom(1000, 2000, 3000), 0.5),
  });

  const cmdGen = inputGen.map<SessCmd>((input) => ({
    name: "transition",
    payload: input,
    run(m) {
      const r1 = resolveMobileSessionTransition(m.state, m.ended, input, m.cleared);
      // STRICT IDEMPOTENCE: re-evaluating immediately with same input MUST be a pure fixed point!
      const r2 = resolveMobileSessionTransition(r1.nextState, r1.nextEnded, input, r1.nextCleared);
      assert.equal(r2.stateChanged, false, "resolveMobileSessionTransition MUST be strictly idempotent (stateChanged)");
      assert.equal(r2.endedChanged, false, "resolveMobileSessionTransition MUST be strictly idempotent (endedChanged)");
      assert.equal(r2.clearedChanged, false, "resolveMobileSessionTransition MUST be strictly idempotent (clearedChanged)");
      assert.equal(r2.clearedTransition, false, "resolveMobileSessionTransition MUST be strictly idempotent (clearedTransition)");

      // Stopped / exited-to-shell isolation on React Query cache sync
      const sync = resolveMobileQuerySessionSync({
        agentKey: input.agentKey,
        session: r1.session,
        hasSession: Boolean(r1.session),
        shellExited: r1.shellExited,
        queryData: {
          sessionKey: "stale:dead-session",
          events: [{ id: "stale_ev", session: "stale:dead-session", ts: 1, kind: "assistant_message", text: "zombie" }],
        },
      });
      if (r1.shellExited || !r1.session) {
        assert.equal(sync.effectivePageData, undefined, "stopped/empty agent MUST suppress cached React Query data");
        assert.equal(sync.pageEvents, undefined);
        assert.equal(sync.sessionSwitchedByPage, false);
      }

      m.state = r1.nextState;
      m.ended = r1.nextEnded;
      m.cleared = r1.nextCleared;
    },
  }));

  assertModel(cmdGen, {
    name: "INV-14-mobile-session-transition-model",
    seed: 14101,
    runs: 120,
    minCommands: 6,
    maxCommands: 20,
    setup: () => {
      const init = createInitialMobileSessionState({
        agentKey: "host1/hc:a1",
        agentSessionKey: "claude:s1",
        program: "claude",
        exitedToShell: false,
      });
      const m: SessModel = {
        state: init.sessionState,
        ended: init.sessionEnded,
        cleared: init.sessionCleared,
      };
      return { model: m, sut: m };
    },
  });

  // Initial mount convergence & not_found isolation + safeDecodeAgentKey totality
  assertProperty(
    gen.record({
      rawKey: gen.oneOf(
        gen.unicodeString({ minLength: 0, maxLength: 30 }),
        gen.constantFrom("%E0%A4%A", "host1%2Fhc%3Aa1", "%ZZbad", "%%%", ""),
      ),
      exitedToShell: gen.bool(0.5),
      isShell: gen.bool(0.5),
      hasLiveEvents: gen.bool(0.5),
      hadActive: gen.bool(0.5),
      cleanCleared: gen.bool(0.5),
    }),
    ({ rawKey, exitedToShell, isShell, hasLiveEvents, hadActive, cleanCleared }) => {
      const decoded = safeDecodeAgentKey(rawKey);
      assert.equal(typeof decoded, "string");

      const nf = resolveMobileNotFoundAction({
        exitedToShell,
        isShell,
        hasLiveEvents,
        hadActive,
        cleanCleared,
      });
      if (!exitedToShell && !isShell) {
        assert.equal(nf.shouldWipe, false, "live non-shell agent must NEVER wipe rendered events on transient not_found");
        assert.equal(nf.sessionEnded, false);
      } else {
        assert.equal(nf.shouldWipe, true);
      }
    },
    { name: "INV-14b-mobile-decode-and-notfound", seed: 14102, runs: 120 },
  );
});
