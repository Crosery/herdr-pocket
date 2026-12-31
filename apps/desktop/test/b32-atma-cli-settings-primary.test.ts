import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { foldConvEvents } from "../src/lib/chatFold.ts";
import {
  AI_BROWSER_HRP_SNIPPETS,
  localDepDisplayName,
  resolvePrimaryCliDisplay,
} from "../src/lib/hrpOptional.ts";
import { formatOpenCuDiagnosisItem } from "../src/views/settings/openCuUiHelper.ts";

describe("B32 Desktop Settings & ChatFold `atma` CLI primary migration", () => {
  test("resolvePrimaryCliDisplay prefers atmaPath over legacy hrpPath/legacyPath and flags legacy-only installs", () => {
    const primary = resolvePrimaryCliDisplay({
      atmaPath: "/Users/demo/.local/bin/atma",
      hrpPath: "/Users/demo/.local/bin/hrp",
      legacyPath: "/Users/demo/.local/bin/hrp",
    });
    assert.equal(primary.cliPath, "/Users/demo/.local/bin/atma");
    assert.equal(primary.usingLegacyOnlyCli, false);

    const legacyOnly = resolvePrimaryCliDisplay({
      atmaPath: null,
      hrpPath: "/Users/demo/.local/bin/hrp",
      legacyPath: "/Users/demo/.local/bin/hrp",
    });
    assert.equal(legacyOnly.cliPath, "/Users/demo/.local/bin/hrp");
    assert.equal(legacyOnly.usingLegacyOnlyCli, true);

    const missing = resolvePrimaryCliDisplay(null);
    assert.equal(missing.cliPath, null);
    assert.equal(missing.usingLegacyOnlyCli, false);
  });

  test("localDepDisplayName, AI_BROWSER_HRP_SNIPPETS, and formatOpenCuDiagnosisItem use `atma` primary semantics", () => {
    assert.equal(localDepDisplayName("herdr-pocket"), "atma");
    assert.equal(localDepDisplayName("uniflo"), "Uniflo");
    assert.equal(localDepDisplayName("herdr"), "herdr");

    const skillInstall = AI_BROWSER_HRP_SNIPPETS.find((s) => s.id === "skill-install");
    assert.equal(skillInstall?.command, "atma skill install");
    const browserStatus = AI_BROWSER_HRP_SNIPPETS.find((s) => s.id === "browser-status");
    assert.match(browserStatus?.command ?? "", /^atma plugin browser/);

    const sanitizedAtma = formatOpenCuDiagnosisItem({
      id: "custom_check",
      label: "自定义检查",
      status: "warn",
      detail: "请运行 `atma cu doctor` 检查状态",
    });
    assert.doesNotMatch(sanitizedAtma.plainDetail, /atma cu doctor/);

    const sanitizedHrp = formatOpenCuDiagnosisItem({
      id: "custom_check_legacy",
      label: "旧命令检查",
      status: "warn",
      detail: "请运行 `hrp cu doctor` 检查状态",
    });
    assert.doesNotMatch(sanitizedHrp.plainDetail, /hrp cu doctor/);
  });

  test("foldConvEvents folds both new `atma` and legacy `hrp` peer envelopes cleanly", () => {
    const id1 = randomUUID();
    const id2 = randomUUID();
    const events: ConvEvent[] = [
      {
        id: "e1",
        session: "codex:1",
        ts: 1,
        kind: "user_message",
        text: JSON.stringify({
          type: "peer_message",
          id: id1,
          from: "host1/hc:t1",
          text: "New atma peer dispatch",
          replyVia: "atma agents reply <id> <text>",
        }),
      },
      {
        id: "e2",
        session: "codex:1",
        ts: 2,
        kind: "user_message",
        text: JSON.stringify({
          type: "peer_reply",
          replyTo: id1,
          from: "host1/hc:t2",
          text: "New atma peer reply",
          note: "Peer reply delivered automatically; do NOT call atma agents reply on a peer_reply.",
        }),
      },
      {
        id: "e3",
        session: "codex:1",
        ts: 3,
        kind: "user_message",
        text: JSON.stringify({
          type: "peer_message",
          id: id2,
          from: "host1/hc:t1",
          text: "Legacy hrp peer dispatch",
          replyVia: "hrp agents reply <id> <text>",
        }),
      },
    ];
    const rows = foldConvEvents(events, "standard");
    assert.deepEqual(
      rows.map((r) => r.kind),
      ["peer", "peer", "peer"],
    );
    assert.equal(rows[0]?.kind === "peer" && rows[0].messages[0]?.text, "New atma peer dispatch");
    assert.equal(rows[1]?.kind === "peer" && rows[1].peer.isReply, true);
    assert.equal(rows[2]?.kind === "peer" && rows[2].messages[0]?.text, "Legacy hrp peer dispatch");
  });
});
