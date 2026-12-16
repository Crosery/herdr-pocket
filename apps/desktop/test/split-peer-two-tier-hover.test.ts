import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

const SHELL_CSS = readFileSync(resolve(import.meta.dirname, "../src/styles/shell.css"), "utf8");

describe("Split-group two-tier sidebar hover hierarchy regression guard", () => {
  it("never collapses .v3-row.in-split:hover and .v3-row.is-split-peer-hover into the same flat rule", () => {
    assert.doesNotMatch(
      SHELL_CSS,
      /\.v3-row\.in-split:hover,\s*\n\s*\.v3-row\.is-split-peer-hover\s*\{/,
      "Hovering a split item must never share the exact flat background rule with non-hovered split peers",
    );
  });

  it("scopes Tier-1 peer-hover tint strictly to :not(:hover):not(.selected) in both light and dark themes", () => {
    assert.match(SHELL_CSS, /\.v3-row\.is-split-peer-hover:not\(:hover\):not\(\.selected\)\s*\{/);
    assert.match(SHELL_CSS, /:root\[data-theme="dark"\]\s+\.v3-row\.is-split-peer-hover:not\(:hover\):not\(\.selected\)\s*\{/);
    assert.match(SHELL_CSS, /\.v3-row\.selected\.is-split-peer-hover:not\(:hover\)\s*\{/);
    assert.match(SHELL_CSS, /:root\[data-theme="dark"\]\s+\.v3-row\.selected\.is-split-peer-hover:not\(:hover\)\s*\{/);
  });

  it("elevates the actually hovered split member into a distinct Tier-2 spotlight card in light and dark themes", () => {
    const lightSpotlight = SHELL_CSS.match(
      /\.v3-row\.in-split:hover,\s*\n\s*\.v3-row\.is-split-peer-hover:not\(\.selected\):hover\s*\{([\s\S]*?)\}/,
    );
    assert.ok(lightSpotlight, "Expected explicit light-mode Tier-2 spotlight rule for hovered split member");
    assert.match(lightSpotlight[1]!, /var\(--v3-raised\)/);
    assert.match(lightSpotlight[1]!, /var\(--v3-accent\)/);
    assert.match(lightSpotlight[1]!, /z-index:\s*3/);

    const darkSpotlight = SHELL_CSS.match(
      /:root\[data-theme="dark"\]\s+\.v3-row\.in-split:hover,\s*\n\s*:root\[data-theme="dark"\]\s+\.v3-row\.is-split-peer-hover:not\(\.selected\):hover\s*\{([\s\S]*?)\}/,
    );
    assert.ok(darkSpotlight, "Expected explicit dark-mode Tier-2 spotlight rule for hovered split member");
    assert.match(darkSpotlight[1]!, /var\(--v3-accent\)/);
    assert.match(darkSpotlight[1]!, /z-index:\s*3/);
  });
});
