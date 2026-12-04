# Hostd Phase 2 Red-Team Attack Ledger (`v0.2.88` post-merge)

- **Executable suite**: `tests/bugs/hostd-redteam-phase2-bugs.test.ts`
- **Scope**: Adversarial re-attack against merged `v0.2.88` hostd fixes (`CdpSession`, `ChunkedPutManager`, `Host.terminal.put`).

## Bugs & Attacks Covered

### `B-RT2-01` — `CdpSession.dropBlankFrame` disarms blank-frame suppression on pre-commit old-page frame
- **Target**: `apps/hostd/src/portal/cdpBrowser.ts` (`CdpSession.dropBlankFrame`)
- **Defect**: `dropBlankFrame` resets `this.transitionStartedAt = 0` on ANY non-blank frame, even when `this.isLoading === true`. During a real Chromium navigation (`navigateTo` / `reload` / `Page.frameStartedLoading`), Chromium's compositor frequently emits 1+ frames of the previous painted page while fetching response headers BEFORE document commit. That old-page frame clears `transitionStartedAt = 0`, permanently disarming blank-frame suppression right before Chromium paints the white commit frame.
- **Expected**: Keep transition gating armed while `this.isLoading === true` (until a painted frame arrives *after* document commit / `Page.frameNavigated` or loading stops), or track commit generation so pre-commit old-page frames cannot disarm blank-frame suppression.

### `B-RT2-02a` & `B-RT2-02b` — `ChunkedPutManager` & `terminal.put` adversarial chaos
- **Target**: `apps/hostd/src/put.ts`, `apps/hostd/src/host.ts`
- **Coverage**:
  - Strict `8 MB - 1 B`, `8 MB`, `8 MB + 1 B` boundary verification on `hc` agents (`hc.put` bypassed above 8 MB).
  - Path traversal & shell metacharacter sanitization (`../../../etc/passwd;rm -rf / clip #0.mp4`).
  - Mid-upload `hostd` restart orphan `uploadId` rejection (`writeChunk` & `finish`).
  - 10 concurrent 9 MB loopback HTTP uploads with SHA-256 verification.
  - Multi-file `terminal.put` batch fallback when `hc.put` rejects file #2 with size-limit error.
