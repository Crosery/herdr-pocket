import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const AUDIT_SCRIPT = resolve(REPO_ROOT, "scripts/verify/release-regression-audit.mjs");
const BASE_BETA28_REF = "e69b05b1";
const HEAD_BETA29_REF = "f8a51367";
const EXPECTED_LOST_EXTERNAL_CHANNELS = ["telegram", "slack", "discord", "email", "webhook"];
const EXPECTED_LOST_QUICK_SERVICES = ["github", "calendar", "rss", "custom_api"];
const EXPECTED_ALL_9_LOST_DESKTOP = [...EXPECTED_LOST_EXTERNAL_CHANNELS, ...EXPECTED_LOST_QUICK_SERVICES];
const EXPECTED_BETA29_MODIFIED_TESTS = 57;

function runAuditCli(extraArgs) {
  const proc = spawnSync(process.execPath, [AUDIT_SCRIPT, ...extraArgs], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(proc.error, undefined, `audit script spawn error: ${proc.error?.message}`);
  return proc;
}

function writeRel(root, relPath, content) {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function gitCommit(cwd, msg) {
  execFileSync("git", ["add", "-A"], { cwd, stdio: "ignore" });
  execFileSync(
    "git",
    ["-c", "user.name=AuditTest", "-c", "user.email=audit@example.com", "commit", "-m", msg],
    { cwd, stdio: "ignore" },
  );
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
}

test("poison pill: catches all 9 lost desktop SSOT connectors (5 channels + 4 unmounted quick services) and 57 unsigned test edits in beta.28..beta.29", () => {
  const proc = runAuditCli(["--base", BASE_BETA28_REF, "--head", HEAD_BETA29_REF, "--json"]);
  assert.equal(proc.status, 1, `expected hard fail exit 1, got ${proc.status}\nstderr=${proc.stderr}`);

  const report = JSON.parse(proc.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.gateA.ok, false);
  assert.equal(report.gateB.ok, false);

  const missingDesktop = report.gateA.unapprovedMissing
    .filter((m) => m.catalog === "desktop.reachableConnectors")
    .map((m) => m.id);
  for (const id of EXPECTED_ALL_9_LOST_DESKTOP) {
    assert.ok(
      missingDesktop.includes(id),
      `Gate A2 must catch lost desktop SSOT connector "${id}"; got ${JSON.stringify(missingDesktop)}`,
    );
  }
  assert.equal(missingDesktop.length, EXPECTED_ALL_9_LOST_DESKTOP.length);

  // Mobile preserved all 14 across mobileSocialPlatforms.ts refactor (0 lost)
  const missingMobile = report.gateA.unapprovedMissing.filter((m) => m.catalog === "mobile.reachableConnectors");
  assert.equal(missingMobile.length, 0);

  // testID changes are advisory-only, never blocking Gate A
  assert.ok(report.advisories.some((a) => a.id === "mobile-assistant-plugins-btn"));
  assert.equal(
    report.gateA.unapprovedMissing.some((m) => m.id === "mobile-assistant-plugins-btn"),
    false,
  );

  assert.equal(report.gateB.totalModifiedOrDeleted, EXPECTED_BETA29_MODIFIED_TESTS);
  assert.equal(report.gateB.unapprovedTestEdits.length, EXPECTED_BETA29_MODIFIED_TESTS);
});

test("positive control: identical base and head passes both Gate A and Gate B with exit 0", () => {
  const proc = runAuditCli(["--base", HEAD_BETA29_REF, "--head", HEAD_BETA29_REF, "--json"]);
  assert.equal(proc.status, 0, `expected exit 0, got ${proc.status}\nstdout=${proc.stdout}\nstderr=${proc.stderr}`);

  const report = JSON.parse(proc.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.gateA.ok, true);
  assert.equal(report.gateB.ok, true);
  assert.equal(report.gateA.unapprovedMissing.length, 0);
  assert.equal(report.gateB.unapprovedTestEdits.length, 0);
});

test("refactor freedom: relocating all 14 entries to new paths/names or direct SSOT iteration passes; orphaning fails", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "hp-release-audit-refactor-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });

  const ssotProto = `export const ASSISTANT_CONNECTOR_KINDS = [
  "feishu", "wechat", "wecom", "dingtalk", "slack", "telegram", "qq",
  "discord", "email", "rss", "webhook", "github", "calendar", "custom_api",
] as const;
`;
  writeRel(repo, "packages/protocol/src/index.ts", ssotProto);
  writeRel(repo, "apps/desktop/src/main.tsx", `import { App } from "./App";\nconsole.log(App);\n`);
  writeRel(
    repo,
    "apps/desktop/src/App.tsx",
    `import { OldWorkspace } from "./components/AssistantInlineWorkspace";\nexport function App() { return OldWorkspace(); }\n`,
  );
  writeRel(
    repo,
    "apps/desktop/src/components/AssistantInlineWorkspace.tsx",
    `import { SettingsQuickServiceStrip } from "./SettingsQuickConnectPanel";
import { startSocialProvision } from "../lib/assistant";
const SOCIAL_PLATFORMS = [
  { id: "wechat", kind: "wechat" }, { id: "wecom", kind: "wecom" }, { id: "feishu", kind: "feishu" },
  { id: "dingtalk", kind: "dingtalk" }, { id: "qq", kind: "qq" }, { id: "telegram", kind: "telegram" },
  { id: "slack", kind: "slack" }, { id: "discord", kind: "discord" }, { id: "email", kind: "email" },
  { id: "webhook", kind: "webhook" },
];
export function OldWorkspace() { return [SOCIAL_PLATFORMS, startSocialProvision, SettingsQuickServiceStrip]; }
`,
  );
  writeRel(
    repo,
    "apps/desktop/src/components/SettingsQuickConnectPanel.tsx",
    `import { ConnectorSetupCard } from "./ConnectorSetupCard";
const QUICK_SERVICE_KINDS = ["github", "rss", "calendar", "custom_api"];
export function SettingsQuickServiceStrip() { return [QUICK_SERVICE_KINDS, ConnectorSetupCard]; }
`,
  );
  writeRel(repo, "apps/desktop/src/components/ConnectorSetupCard.tsx", `export function ConnectorSetupCard() { return null; }\n`);
  writeRel(repo, "apps/desktop/src/lib/assistant.ts", `export function startSocialProvision() {}\n`);
  writeRel(repo, "apps/desktop/src/mobile/OldMobileTab.tsx", `export const Old = () => <button data-testid="old-legacy-btn" />;\n`);
  const baseSha = gitCommit(repo, "base with old paths and old array names");

  // Refactor 1: completely delete old files, old array names, and old data-testid; move all 14 to brand-new files & names
  rmSync(join(repo, "apps/desktop/src/components/AssistantInlineWorkspace.tsx"));
  rmSync(join(repo, "apps/desktop/src/components/SettingsQuickConnectPanel.tsx"));
  rmSync(join(repo, "apps/desktop/src/mobile/OldMobileTab.tsx"));
  writeRel(
    repo,
    "apps/desktop/src/App.tsx",
    `import { UnifiedSourcesHub } from "./views/phone/UnifiedSourcesHub";\nexport function App() { return UnifiedSourcesHub(); }\n`,
  );
  writeRel(
    repo,
    "apps/desktop/src/lib/channelCatalog.ts",
    `export const UNIFIED_CHANNEL_ENTRIES = [
  { kind: "feishu" }, { kind: "wechat" }, { kind: "wecom" }, { kind: "dingtalk" }, { kind: "qq" },
  { kind: "telegram" }, { kind: "slack" }, { kind: "discord" }, { kind: "email" }, { kind: "webhook" },
  { kind: "github" }, { kind: "calendar" }, { kind: "rss" }, { kind: "custom_api" },
];
`,
  );
  writeRel(
    repo,
    "apps/desktop/src/views/phone/UnifiedSourcesHub.tsx",
    `import { ConnectorSetupCard } from "../../components/ConnectorSetupCard";
import { UNIFIED_CHANNEL_ENTRIES } from "../../lib/channelCatalog";
export function UnifiedSourcesHub() { return [UNIFIED_CHANNEL_ENTRIES, ConnectorSetupCard]; }
`,
  );
  const relocatedSha = gitCommit(repo, "relocate all 14 entries to new phone hub and new variable names");

  const relocatedProc = runAuditCli(["--repo", repo, "--base", baseSha, "--head", relocatedSha, "--json"]);
  assert.equal(relocatedProc.status, 0, `relocated refactor must pass\nstdout=${relocatedProc.stdout}\nstderr=${relocatedProc.stderr}`);
  const relocatedReport = JSON.parse(relocatedProc.stdout);
  assert.equal(relocatedReport.ok, true);
  assert.equal(relocatedReport.gateA.ok, true);
  assert.ok(relocatedReport.advisories.some((a) => a.id === "old-legacy-btn"));

  // Refactor 2: iterate protocol SSOT ASSISTANT_CONNECTOR_KINDS directly with zero hardcoded kind literals
  rmSync(join(repo, "apps/desktop/src/lib/channelCatalog.ts"));
  writeRel(
    repo,
    "apps/desktop/src/views/phone/UnifiedSourcesHub.tsx",
    `import { ASSISTANT_CONNECTOR_KINDS } from "@herdr-pocket/protocol";
import { ConnectorSetupCard } from "../../components/ConnectorSetupCard";
export function UnifiedSourcesHub() { return ASSISTANT_CONNECTOR_KINDS.map((k) => [k, ConnectorSetupCard]); }
`,
  );
  const ssotDirectSha = gitCommit(repo, "render all 14 directly from protocol SSOT");
  const ssotDirectProc = runAuditCli(["--repo", repo, "--base", baseSha, "--head", ssotDirectSha, "--json"]);
  assert.equal(ssotDirectProc.status, 0, `direct SSOT iteration must pass\nstdout=${ssotDirectProc.stdout}`);

  // Negative check: leaving UnifiedSourcesHub on disk but unmounting it from App.tsx MUST fail
  writeRel(repo, "apps/desktop/src/App.tsx", `export function App() { return null; }\n`);
  const orphanSha = gitCommit(repo, "orphan unified sources hub");
  const orphanProc = runAuditCli(["--repo", repo, "--base", baseSha, "--head", orphanSha, "--json"]);
  assert.equal(orphanProc.status, 1, "orphaned connector hub must fail reachability gate");
  const orphanReport = JSON.parse(orphanProc.stdout);
  assert.equal(orphanReport.gateA.unapprovedMissing.length, 14);
});

test("audit manifest sign-off rejects unverified entries and passes only when every item is explicitly approved", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hp-release-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const baseRun = runAuditCli(["--base", BASE_BETA28_REF, "--head", HEAD_BETA29_REF, "--json"]);
  const baseline = JSON.parse(baseRun.stdout);

  const badManifestPath = join(dir, "bad-manifest.json");
  writeFileSync(
    badManifestPath,
    JSON.stringify({
      approvedDeprecations: baseline.gateA.unapprovedMissing.map((m) => ({
        catalog: m.catalog,
        id: m.id,
        reason: "reviewed deprecation",
      })),
      approvedTestEdits: baseline.gateB.unapprovedTestEdits.map((e) => ({
        path: e.path,
        reason: "missing verification flag",
        verifiedNoFeatureLoss: false,
      })),
    }),
  );
  const badProc = runAuditCli([
    "--base", BASE_BETA28_REF, "--head", HEAD_BETA29_REF, "--audit-manifest", badManifestPath, "--json",
  ]);
  assert.equal(badProc.status, 1, "verifiedNoFeatureLoss=false must fail closed");
  const badReport = JSON.parse(badProc.stdout);
  assert.equal(badReport.gateA.ok, true);
  assert.equal(badReport.gateB.ok, false);

  const goodManifestPath = join(dir, "good-manifest.json");
  writeFileSync(
    goodManifestPath,
    JSON.stringify({
      approvedDeprecations: baseline.gateA.unapprovedMissing.map((m) => ({
        catalog: m.catalog,
        id: m.id,
        reason: "explicitly audited deprecation",
      })),
      approvedTestEdits: baseline.gateB.unapprovedTestEdits.map((e) => ({
        path: e.path,
        reason: "audited and confirmed no silent feature loss",
        verifiedNoFeatureLoss: true,
      })),
    }),
  );
  const goodProc = runAuditCli([
    "--base", BASE_BETA28_REF, "--head", HEAD_BETA29_REF, "--audit-manifest", goodManifestPath, "--json",
  ]);
  assert.equal(goodProc.status, 0, `expected exit 0 with complete manifest\nstdout=${goodProc.stdout}`);
  const goodReport = JSON.parse(goodProc.stdout);
  assert.equal(goodReport.ok, true);
  assert.equal(goodReport.gateA.approvedMissing.length, baseline.gateA.totalMissing);
  assert.equal(goodReport.gateB.approvedTestEdits.length, EXPECTED_BETA29_MODIFIED_TESTS);
});
