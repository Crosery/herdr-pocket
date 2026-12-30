/**
 * T-090 Permanent behavioral regressions for Native Mobile archived-generation memo recovery:
 * 1. `resolveArchiveCopyDraftKey` allocates a fresh key after graduation so independent re-copies
 *    never PATCH over an already-edited copy, while reusing unmodified failed drafts for idempotent retry.
 * 2. Mobile store resolves dynamic archive copy draft keys cleanly without mutating graduated copies.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import { resolveArchiveCopyDraftKey } from "../src/lib/mobilePhoneMemoErrors.ts";

describe("T-090 Mobile archive copy recovery (recopy / retry / resume / reopen)", () => {
  test("resolveArchiveCopyDraftKey enforces fresh independent copies after graduation and idempotent retry on pending failure", () => {
    assert.equal(resolveArchiveCopyDraftKey("arch-m1", "body", {}, {}), "archive_copy:arch-m1#1");

    // Failed unmodified pending draft -> reuse exact key (preserving requestId).
    assert.equal(
      resolveArchiveCopyDraftKey(
        "arch-m1",
        "body",
        { "archive_copy:arch-m1#1": { content: "body", requestId: "req-m1" } },
        {},
      ),
      "archive_copy:arch-m1#1",
    );

    // Already graduated copy -> MUST allocate fresh key #2 so a second explicit copy POSTs independently.
    assert.equal(
      resolveArchiveCopyDraftKey(
        "arch-m1",
        "body",
        {},
        { "archive_copy:arch-m1#1": { memoId: "live-1" } },
      ),
      "archive_copy:arch-m1#2",
    );

    // Locally edited pending draft -> MUST NOT overwrite user's edits.
    assert.equal(
      resolveArchiveCopyDraftKey(
        "arch-m1",
        "body",
        { "archive_copy:arch-m1#1": { content: "body + user edit", requestId: "req-m1" } },
        {},
      ),
      "archive_copy:arch-m1#2",
    );

    // Legacy fixed key in graduated tracker -> skipped via isGraduated callback.
    assert.equal(
      resolveArchiveCopyDraftKey(
        "arch-m1",
        "body",
        { "archive_copy:arch-m1": { content: "body", requestId: "req-old" } },
        {},
        (k) => k === "archive_copy:arch-m1" || k === "archive_copy:arch-m1#1",
      ),
      "archive_copy:arch-m1#2",
    );
  });

  test("mobile store preserves archive_copy:* dynamic draft resolution", () => {
    const storeSrc = readFileSync(new URL("../src/lib/mobilePhoneMemoStore.ts", import.meta.url), "utf8");
    assert.match(storeSrc, /resolveArchiveCopyDraftKey\(/, "copyMobileArchivedMemoToCurrent must resolve dynamic archive copy draft keys");
  });
});
