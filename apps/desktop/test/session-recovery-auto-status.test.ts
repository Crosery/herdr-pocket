import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  countTrackedLostFromKey,
  countTrackedLostSessions,
  hasAutoResumingHostFromKey,
  hasAutoResumingHosts,
  selectAutoResumingKey,
  selectTrackedLostKey,
  type RestoreCacheState,
} from "../src/lib/recoveryFilter.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DESKTOP_SRC = join(HERE, "..", "src");

describe("Desktop session recovery auto-status selectors & non-nagging UI contract", () => {
  it("tracks autoResuming per online host independently of offline hosts and clears cleanly when done", () => {
    const cacheResuming: RestoreCacheState = {
      updatedAt: 1000,
      byHost: {
        h1: { autoResume: true, autoResuming: true, autoResumedCount: 2, unifloReady: true, trackedLostCount: 3, items: [] },
        h2: { autoResume: true, autoResuming: false, autoResumedCount: 0, unifloReady: true, trackedLostCount: 0, items: [] },
      },
    };
    const onlineAll = new Set(["h1", "h2"]);
    const onlineOnlyH2 = new Set(["h2"]);

    const resumingKey = selectAutoResumingKey(cacheResuming);
    assert.equal(resumingKey, "h1");
    assert.equal(hasAutoResumingHostFromKey(resumingKey, onlineAll), true);
    assert.equal(hasAutoResumingHosts(cacheResuming, onlineAll), true);
    // Offline host must NOT keep auto-resuming indicator active
    assert.equal(hasAutoResumingHostFromKey(resumingKey, onlineOnlyH2), false);
    assert.equal(hasAutoResumingHosts(cacheResuming, onlineOnlyH2), false);

    // Lost count sums only online hosts
    const lostKey = selectTrackedLostKey(cacheResuming);
    assert.equal(countTrackedLostFromKey(lostKey, onlineAll), 3);
    assert.equal(countTrackedLostFromKey(lostKey, onlineOnlyH2), 0);
    assert.equal(countTrackedLostSessions(cacheResuming, onlineAll), 3);

    // Once auto-recovery finishes and all sessions are live, both indicators clear to zero/false
    const cacheDone: RestoreCacheState = {
      updatedAt: 2000,
      byHost: {
        h1: { autoResume: true, autoResuming: false, autoResumedCount: 5, unifloReady: true, trackedLostCount: 0, items: [] },
        h2: { autoResume: true, autoResuming: false, autoResumedCount: 0, unifloReady: true, trackedLostCount: 0, items: [] },
      },
    };
    assert.equal(selectAutoResumingKey(cacheDone), "");
    assert.equal(hasAutoResumingHosts(cacheDone, onlineAll), false);
    assert.equal(countTrackedLostSessions(cacheDone, onlineAll), 0);
  });

  it("suppresses urgent manual restore alert while auto-recovery is active and re-polls boundedly until settled", () => {
    const shellWorkSrc = readFileSync(join(DESKTOP_SRC, "shell", "ShellWork.tsx"), "utf8");
    const desktopShellSrc = readFileSync(join(DESKTOP_SRC, "shell", "DesktopShell.tsx"), "utf8");

    assert.match(shellWorkSrc, /anyHostAutoResuming \?/, "ShellWork must check anyHostAutoResuming before showing manual alert");
    assert.match(shellWorkSrc, /自动恢复中…/, "ShellWork must render calm non-blocking auto-recovery status");
    assert.match(desktopShellSrc, /hasAutoResumingHosts/, "DesktopShell must keep bounded follow-up polling while autoResuming");
    assert.match(desktopShellSrc, /RESTORE_SETTLE_FOLLOWUP_DELAYS_MS/, "DesktopShell must poll across named bounded multi-step settle schedule");
  });
});
