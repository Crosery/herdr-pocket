/**
 * T-089 Native Mobile Explicit-Back-Only Memo Graph Return, Immutable Incarnation Binding & Honest Onboarding Guide Tests.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import { deriveMemoTitleAndExcerpt } from "../../../packages/protocol/src/assistantMemo.ts";
import { classifyMobileMemoSyncError } from "../src/lib/mobilePhoneMemoErrors.ts";
import {
  cancelPendingMobileMemoGraphReturn,
  confirmMobileMemoGraphExplicitReturn,
  consumeExplicitMobileMemoGraphReturn,
  registerMobileMemoGraphReturn,
  resolveMobileProjectSeatFingerprint,
} from "../src/lib/mobileMemoGraphReturn.ts";

describe("T-089 Mobile explicit-back-only memo graph return gate", () => {
  test("1. Arbitrary refocus without explicit Back returns null and clears stale target", () => {
    registerMobileMemoGraphReturn({ assistantId: "main", memoId: "memo-1", fromPhone: true, scopeKey: "s1|d1|main" });
    assert.equal(consumeExplicitMobileMemoGraphReturn({ currentScopeKey: "s1|d1|main" }), null);
    confirmMobileMemoGraphExplicitReturn();
    assert.equal(consumeExplicitMobileMemoGraphReturn({ currentScopeKey: "s1|d1|main" }), null);
  });

  test("2. Alert deep-link cancel clears pending return even before refocus", () => {
    registerMobileMemoGraphReturn({ assistantId: "main", memoId: "memo-2", fromPhone: true, scopeKey: "s1|d1|main" });
    cancelPendingMobileMemoGraphReturn();
    confirmMobileMemoGraphExplicitReturn();
    assert.equal(consumeExplicitMobileMemoGraphReturn({ currentScopeKey: "s1|d1|main" }), null);
  });

  test("3. Mutable profile edits (name/updatedAt/notes/avatar) preserve incarnation and restore cleanly", () => {
    const initial = [{ bot: { projectId: "proj-a", name: "项目甲", createdAt: 100, updatedAt: 200 } }];
    const edited = [{ bot: { projectId: "proj-a", name: "改名后", createdAt: 100, updatedAt: 999 } }];
    const fp = resolveMobileProjectSeatFingerprint("proj-a", initial);
    assert.equal(fp, "proj-a@100");
    assert.equal(resolveMobileProjectSeatFingerprint("proj-a", edited), "proj-a@100");

    registerMobileMemoGraphReturn({ assistantId: "proj-a", memoId: "memo-9", fromPhone: true, scopeKey: "s1|d1|proj-a", seatFingerprint: fp, generationUid: "gen-1" });
    confirmMobileMemoGraphExplicitReturn();
    assert.deepEqual(
      consumeExplicitMobileMemoGraphReturn({
        currentScopeKey: "s1|d1|proj-a",
        resolveSeatFingerprint: (aid) => resolveMobileProjectSeatFingerprint(aid, edited),
      }),
      { assistantId: "proj-a", memoId: "memo-9", fromPhone: true, scopeKey: "s1|d1|proj-a", seatFingerprint: fp, generationUid: "gen-1" },
    );
    assert.equal(consumeExplicitMobileMemoGraphReturn({ currentScopeKey: "s1|d1|proj-a" }), null);
  });

  test("4. Switching paired device/server invalidates return ticket even on explicit Back", () => {
    registerMobileMemoGraphReturn({ assistantId: "main", memoId: "memo-1", fromPhone: true, scopeKey: "fixture|anon|main" });
    confirmMobileMemoGraphExplicitReturn();
    assert.equal(consumeExplicitMobileMemoGraphReturn({ currentScopeKey: "fixture|anon-other|main" }), null);
    assert.equal(consumeExplicitMobileMemoGraphReturn({ currentScopeKey: "fixture|anon|main" }), null);
  });

  test("5. Removing, replacing, tombstoning, or empty-at-entry seat drift invalidates return ticket", () => {
    const initial = [{ bot: { projectId: "project", createdAt: 10 } }];
    const fp = resolveMobileProjectSeatFingerprint("project", initial);

    // Seat removed
    registerMobileMemoGraphReturn({ assistantId: "project", memoId: "m1", fromPhone: true, scopeKey: "s1|d1|project", seatFingerprint: fp });
    confirmMobileMemoGraphExplicitReturn();
    assert.equal(consumeExplicitMobileMemoGraphReturn({ currentScopeKey: "s1|d1|project", resolveSeatFingerprint: (aid) => resolveMobileProjectSeatFingerprint(aid, []) }), null);

    // Seat replaced (different createdAt)
    registerMobileMemoGraphReturn({ assistantId: "project", memoId: "m1", fromPhone: true, scopeKey: "s1|d1|project", seatFingerprint: fp });
    confirmMobileMemoGraphExplicitReturn();
    assert.equal(consumeExplicitMobileMemoGraphReturn({ currentScopeKey: "s1|d1|project", resolveSeatFingerprint: (aid) => resolveMobileProjectSeatFingerprint(aid, [{ bot: { projectId: "project", createdAt: 20 } }]) }), null);

    // Empty-at-entry (seatFingerprint === null) -> recreated project@20 must NOT falsely match
    registerMobileMemoGraphReturn({ assistantId: "project", memoId: "m1", fromPhone: true, scopeKey: "s1|d1|project", seatFingerprint: null });
    confirmMobileMemoGraphExplicitReturn();
    assert.equal(consumeExplicitMobileMemoGraphReturn({ currentScopeKey: "s1|d1|project", resolveSeatFingerprint: (aid) => resolveMobileProjectSeatFingerprint(aid, [{ bot: { projectId: "project", createdAt: 20 } }]) }), null);

    // Seat tombstoned
    registerMobileMemoGraphReturn({ assistantId: "project", memoId: "m1", fromPhone: true, scopeKey: "s1|d1|project", seatFingerprint: fp });
    confirmMobileMemoGraphExplicitReturn();
    assert.equal(consumeExplicitMobileMemoGraphReturn({ currentScopeKey: "s1|d1|project", resolveSeatFingerprint: (aid) => resolveMobileProjectSeatFingerprint(aid, initial, (id) => id === "project") }), null);
  });

  test("6. app/assistant.tsx cancels pending return, onboarding card is honest, and checklist excerpt strips raw - [ ]", () => {
    const linkSrc = readFileSync(new URL("../src/app/assistant.tsx", import.meta.url), "utf8");
    assert.match(linkSrc, /cancelPendingMobileMemoGraphReturn\(\)/);
    assert.match(linkSrc, /<Redirect\s+href="\/"\s*\/>/);

    const cardSrc = readFileSync(new URL("../src/components/MobileOnboardingPhoneCard.tsx", import.meta.url), "utf8");
    assert.match(cardSrc, /手机在哪/);
    assert.match(cardSrc, /知道了，去顶栏点手机/);
    assert.doesNotMatch(cardSrc, />\s*看看它的手机\s*</);

    const preview = deriveMemoTitleAndExcerpt("出行清单\n- [ ] 带证件\n- [x] 订机票");
    assert.equal(preview.title, "出行清单");
    assert.ok(!preview.excerpt.includes("- [ ]") && !preview.excerpt.includes("- [x]"));
    assert.ok(preview.excerpt.includes("带证件") && preview.excerpt.includes("✓ 订机票"));
  });

  test("7. Item-specific 404 not_found is distinguished from legacy collection 404 and never resurrects purged memos", () => {
    const itemPurged = classifyMobileMemoSyncError({ status: 404, code: "not_found", message: "未找到这条备忘录" }, "update");
    assert.equal(itemPurged.kind, "not_found");
    assert.match(itemPurged.message, /永久删除/);
    assert.doesNotMatch(itemPurged.message, /版本较旧/);

    const legacyLoad = classifyMobileMemoSyncError({ status: 404, message: "Not Found" }, "load");
    assert.equal(legacyLoad.kind, "legacy_server");

    const legacyRoute = classifyMobileMemoSyncError({ status: 404, message: "Cannot PATCH /v1/assistant/memos/m1" }, "update");
    assert.equal(legacyRoute.kind, "legacy_server");

    const mobTab = readFileSync(new URL("../src/components/MobilePhoneMemoTab.tsx", import.meta.url), "utf8");
    const deskTab = readFileSync(new URL("../../desktop/src/components/AssistantPhoneMemoTab.tsx", import.meta.url), "utf8");
    assert.match(mobTab, /mobile-phone-memo-save-as-new/);
    assert.match(deskTab, /phone-memo-save-as-new/);
    assert.match(mobTab, /handleSaveAsNewMemo[\s\S]*?explicitAiSelectedRef\.current \? draftAiRefRef\.current : false/);
    assert.match(deskTab, /handleSaveAsNewMemo[\s\S]*?explicitAiSelectedRef\.current \? draftAiRefRef\.current : false/);
    assert.match(mobTab, /handleSaveAsNewMemo[\s\S]*?editorSessionRef\.current === sessionAtSubmit/);
    assert.match(deskTab, /handleSaveAsNewMemo[\s\S]*?editorSessionRef\.current === sessionAtSubmit/);
    assert.match(mobTab, /handleSaveAsNewMemo[\s\S]*?draftKey: oldTargetId/);
    assert.match(deskTab, /handleSaveAsNewMemo[\s\S]*?draftKey: oldTargetId/);
    assert.doesNotMatch(mobTab, /Boolean\(unsynced && !memos\.some/);
    assert.doesNotMatch(deskTab, /Boolean\(unsynced && !state\.memos\.some/);

    const phoneSheet = readFileSync(new URL("../src/components/MobileAssistantPhoneSheet.tsx", import.meta.url), "utf8");
    assert.match(phoneSheet, /socialPhoneStatus === "loading" \|\| socialPhoneStatus === "idle"/);
    assert.match(phoneSheet, /socialPhoneStatus === "ready" && \(!currentAssistant\.authorized/);
  });
});
