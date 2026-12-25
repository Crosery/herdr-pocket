/**
 * Cross-Engine Governance CLI (`hrp item ...`):
 * - `hrp item audit <item-id> [--base <ref>] [--target <ref>] [--repo <dir>] [--json|--ai]`
 * - `hrp item verdict issue <item-id> --status PASS|FAIL|INCONCLUSIVE --evidence <ref>`
 *   (STRICTLY NO `--role` flag — role is resolved exclusively server-side!)
 * - `hrp item verdict verify <item-id> [--base <ref>] [--target <ref>] [--repo <dir>] [--json|--ai]`
 * - `hrp item merge <item-id> [--source <ref>] [--base <ref>] [--repo <dir>] [--json|--ai]`
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  GOVERNANCE_API_PREFIX, GOVERNANCE_LIMITS, isValidGovernanceIdentifier, isVerdictStatus,
  type GovernanceAuditReport, type GovernanceMergeGateResult, type GovernanceVerdictRecord,
} from "@herdr-pocket/protocol";
import { loadConfig } from "./config.ts";
import {
  EXIT_FAIL, EXIT_USAGE, buildJsonEnvelope, extractLeadingOutputFlags, extractOutputFlags,
  printJsonEnvelope, resolveOutputContext, type OutputModeFlags,
} from "./cliStyle.ts";
import { auditGitWorkspace, computeGitDualFingerprint, isGitWorkingTreeClean } from "./governanceAudit.ts";

export interface ItemGovernanceCliResult {
  exitCode: number;
  command: string;
  payload: unknown;
  text: string;
  aiText: string;
  errorCode?: string;
  next?: string[];
}
export interface ItemGovernanceRunOptions { cwd?: string; server?: string; token?: string; sessionId?: string; fetchImpl?: typeof fetch }
interface RelayConnection { server: string; token: string }

const SHORT_LEN = GOVERNANCE_LIMITS.SHORT_HASH_DISPLAY_CHARS;
const COMMON_OPTS = {
  base: { type: "string" as const },
  target: { type: "string" as const },
  repo: { type: "string" as const },
  server: { type: "string" as const },
  token: { type: "string" as const },
};

function resolveRelayConnection(flagServer?: string, flagToken?: string, opts?: ItemGovernanceRunOptions): RelayConnection | null {
  const cfg = loadConfig();
  const server = (flagServer ?? opts?.server ?? process.env.HRP_RELAY_URL ?? cfg?.server ?? "").trim().replace(/\/+$/, "");
  const token = (flagToken ?? opts?.token ?? process.env.HRP_GOVERNANCE_TOKEN ?? cfg?.token ?? "").trim();
  return server && token ? { server, token } : null;
}

async function governanceHttp<T>(
  conn: RelayConnection,
  path: string,
  init: { method?: string; body?: unknown; fetchImpl?: typeof fetch },
): Promise<{ ok: boolean; status: number; data: T & { error?: { code?: string; message?: string } } }> {
  const fetcher = init.fetchImpl ?? fetch;
  const res = await fetcher(`${conn.server}${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${conn.token}` },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(GOVERNANCE_LIMITS.CLI_RELAY_TIMEOUT_MS),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: { code?: string; message?: string } };
  return { ok: res.ok, status: res.status, data };
}

function fail(command: string, exitCode: number, error: string, errorCode: string, next: string[], extra?: Record<string, unknown>): ItemGovernanceCliResult {
  return { exitCode, command, payload: { error, ...extra }, text: error, aiText: `status=error command="${command}" code=${errorCode} message=${JSON.stringify(error)}`, errorCode, next };
}

function usageText(): string {
  return [
    "hrp item — 跨引擎确定性治理审计、服务端验票与快进合入锁",
    "Usage:",
    "  hrp item audit <item-id> [--base <ref>] [--target <ref>] [--repo <dir>] [--json|--ai]",
    "  hrp item verdict issue <item-id> --status PASS|FAIL|INCONCLUSIVE --evidence <ref> [--session <id>] [--summary <text>] [--json|--ai]",
    "  hrp item verdict verify <item-id> [--base <ref>] [--target <ref>] [--repo <dir>] [--json|--ai]",
    "  hrp item merge <item-id> [--source <ref>] [--base <ref>] [--repo <dir>] [--json|--ai]",
  ].join("\n");
}

function verdictUsageText(): string {
  return [
    "hrp item verdict — 服务端绑角色双指纹验票",
    "Usage:",
    "  hrp item verdict issue <item-id> --status PASS|FAIL|INCONCLUSIVE --evidence <ref> [--session <id>] [--summary <text>] [--base <ref>] [--target <ref>]",
    "  hrp item verdict verify <item-id> [--base <ref>] [--target <ref>] [--repo <dir>]",
    "Note: 严禁客户端传 --role；签发角色由服务端按已注册会话严格绑定。",
  ].join("\n");
}

function parseStrict<T extends Record<string, { type: "string" | "boolean" }>>(args: readonly string[], options: T) {
  return parseArgs({ args: [...args], allowPositionals: true, strict: true, options });
}

function resolveCommitSha(repoDir: string, ref: string): string | null {
  if (!ref || ref.startsWith("-")) return null;
  const r = spawnSync("git", ["-c", "core.quotepath=false", "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { cwd: repoDir, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Programmatic entry point for `hrp item ...` (testable without `process.exit`). */
export async function runItemGovernanceCli(argv: readonly string[], opts?: ItemGovernanceRunOptions): Promise<ItemGovernanceCliResult> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "help" || sub === "-h" || sub === "--help") {
    return { exitCode: 0, command: "item help", payload: { help: usageText() }, text: usageText(), aiText: usageText() };
  }
  const defaultRepo = resolve(opts?.cwd ?? process.cwd());

  if (sub === "audit") {
    let parsed;
    try { parsed = parseStrict(rest, COMMON_OPTS); } catch (e) { return fail("item audit", EXIT_USAGE, `Usage error: ${e instanceof Error ? e.message : String(e)}`, "usage", ["hrp item --help"]); }
    const itemId = parsed.positionals[0]?.trim() ?? "";
    if (!isValidGovernanceIdentifier(itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS)) return fail("item audit", EXIT_USAGE, "valid <item-id> is required", "usage", ["hrp item audit <item-id> --json"]);
    const localAudit: GovernanceAuditReport = auditGitWorkspace({ repoDir: resolve(parsed.values.repo ?? defaultRepo), itemId, baseRef: parsed.values.base, targetRef: parsed.values.target });
    const conn = resolveRelayConnection(parsed.values.server, parsed.values.token, opts);
    let relayAudit: unknown = null;
    if (conn) {
      const qs = new URLSearchParams({ baseRef: localAudit.baseRef, headSha: localAudit.headSha, committedPatchId: localAudit.committedPatchId, dirtyTreeHash: localAudit.dirtyTreeHash });
      try {
        const res = await governanceHttp<Record<string, unknown>>(conn, `${GOVERNANCE_API_PREFIX}/items/${encodeURIComponent(itemId)}/audit?${qs}`, { method: "GET", fetchImpl: opts?.fetchImpl });
        if (res.ok) relayAudit = res.data;
      } catch { /* local git audit still succeeds deterministically */ }
    }
    const label = localAudit.clean ? "CLEAN" : `VIOLATIONS(${localAudit.violations.length})`;
    const text = `item ${itemId}: ${label} patch=${localAudit.committedPatchId.slice(0, SHORT_LEN)} dirty=${localAudit.dirtyTreeHash.slice(0, SHORT_LEN)}`;
    return {
      exitCode: localAudit.clean ? 0 : EXIT_FAIL,
      command: "item audit",
      payload: { itemId, audit: localAudit, ...(relayAudit ? { relay: relayAudit } : {}) },
      text,
      aiText: `status=${localAudit.clean ? "ok" : "fail"} item=${itemId} violations=${localAudit.violations.length} patch=${localAudit.committedPatchId.slice(0, SHORT_LEN)} dirty=${localAudit.dirtyTreeHash.slice(0, SHORT_LEN)}`,
      ...(!localAudit.clean ? { errorCode: "audit_violations", next: ["修复上述审计违规后重新执行 hrp item audit"] } : {}),
    };
  }

  if (sub === "verdict") {
    const [action, ...vArgs] = rest;
    if (!action || action === "help" || action === "-h" || action === "--help") {
      return { exitCode: 0, command: "item verdict help", payload: { help: verdictUsageText() }, text: verdictUsageText(), aiText: verdictUsageText() };
    }
    if (action === "issue") {
      if (vArgs.some((t) => t === "--role" || t.startsWith("--role="))) {
        return fail("item verdict issue", EXIT_USAGE, "--role is strictly forbidden: verdict issuer role is resolved exclusively server-side from the registered session.", "forbidden_flag", ["hrp item verdict --help"]);
      }
      let parsed;
      try { parsed = parseStrict(vArgs, { ...COMMON_OPTS, status: { type: "string" }, evidence: { type: "string" }, session: { type: "string" }, summary: { type: "string" } }); }
      catch (e) { return fail("item verdict issue", EXIT_USAGE, `Usage error: ${e instanceof Error ? e.message : String(e)}`, "usage", ["hrp item verdict --help"]); }
      const itemId = parsed.positionals[0]?.trim() ?? "";
      const status = (parsed.values.status ?? "").trim().toUpperCase();
      const evidenceRef = (parsed.values.evidence ?? "").trim();
      const issuerSessionId = (parsed.values.session ?? opts?.sessionId ?? process.env.HRP_SESSION_ID ?? "").trim();
      if (!isValidGovernanceIdentifier(itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS)) return fail("item verdict issue", EXIT_USAGE, "valid <item-id> is required", "usage", ["hrp item verdict --help"]);
      if (!isVerdictStatus(status)) return fail("item verdict issue", EXIT_USAGE, "--status must be PASS, FAIL, or INCONCLUSIVE", "usage", ["hrp item verdict --help"]);
      if (!evidenceRef) return fail("item verdict issue", EXIT_USAGE, "--evidence <ref> is required", "usage", ["hrp item verdict --help"]);
      if (!issuerSessionId) return fail("item verdict issue", EXIT_USAGE, "issuer session ID is required (--session or HRP_SESSION_ID)", "usage", ["hrp item verdict --help"]);
      const conn = resolveRelayConnection(parsed.values.server, parsed.values.token, opts);
      if (!conn) return fail("item verdict issue", EXIT_FAIL, "relay server and bearer token required", "auth", ["hrp login"]);
      const fp = computeGitDualFingerprint(resolve(parsed.values.repo ?? defaultRepo), parsed.values.base, parsed.values.target);
      const res = await governanceHttp<{ verdict?: GovernanceVerdictRecord }>(
        conn, `${GOVERNANCE_API_PREFIX}/items/${encodeURIComponent(itemId)}/verdicts`,
        { method: "POST", body: { issuerSessionId, status, evidenceRef, ...(parsed.values.summary ? { summary: parsed.values.summary } : {}), ...fp }, fetchImpl: opts?.fetchImpl },
      );
      if (!res.ok) return fail("item verdict issue", EXIT_FAIL, `Verdict rejected (${res.status}): ${res.data?.error?.message ?? `HTTP ${res.status}`}`, "verdict_rejected", ["确认当前会话已在服务端注册为 qa 或 strict_leader"], { status: res.status });
      const v = res.data.verdict;
      const text = `Verdict issued: item=${itemId} role=${v?.role ?? "unknown"} status=${v?.status ?? status} patch=${fp.committedPatchId.slice(0, SHORT_LEN)}`;
      return { exitCode: 0, command: "item verdict issue", payload: res.data, text, aiText: `status=ok item=${itemId} role=${v?.role ?? "unknown"} verdict=${v?.status ?? status}` };
    }

    if (action === "verify") {
      let parsed;
      try { parsed = parseStrict(vArgs, COMMON_OPTS); } catch (e) { return fail("item verdict verify", EXIT_USAGE, `Usage error: ${e instanceof Error ? e.message : String(e)}`, "usage", ["hrp item verdict --help"]); }
      const itemId = parsed.positionals[0]?.trim() ?? "";
      if (!isValidGovernanceIdentifier(itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS)) return fail("item verdict verify", EXIT_USAGE, "valid <item-id> is required", "usage", ["hrp item verdict --help"]);
      const conn = resolveRelayConnection(parsed.values.server, parsed.values.token, opts);
      if (!conn) return fail("item verdict verify", EXIT_FAIL, "relay server and bearer token required", "auth", ["hrp login"]);
      const fp = computeGitDualFingerprint(resolve(parsed.values.repo ?? defaultRepo), parsed.values.base, parsed.values.target);
      const qs = new URLSearchParams({ baseRef: fp.baseRef, headSha: fp.headSha, committedPatchId: fp.committedPatchId, dirtyTreeHash: fp.dirtyTreeHash });
      const res = await governanceHttp<GovernanceMergeGateResult>(conn, `${GOVERNANCE_API_PREFIX}/items/${encodeURIComponent(itemId)}/verdicts/verify?${qs}`, { method: "GET", fetchImpl: opts?.fetchImpl });
      if (!res.ok) return fail("item verdict verify", EXIT_FAIL, `Verify failed (${res.status}): ${res.data?.error?.message ?? `HTTP ${res.status}`}`, "verify_failed", ["hrp item audit " + itemId], { status: res.status });
      const qa = res.data.qaVerdict;
      const leader = res.data.strictLeaderVerdict;
      const ok = qa?.freshness === "FRESH" && qa?.status === "PASS" && leader?.freshness === "FRESH" && leader?.status === "PASS";
      const text = `Verdicts(${itemId}): QA=${qa?.status ?? "NONE"}/${qa?.freshness ?? "MISSING"} Leader=${leader?.status ?? "NONE"}/${leader?.freshness ?? "MISSING"}`;
      return {
        exitCode: ok ? 0 : EXIT_FAIL, command: "item verdict verify", payload: res.data, text,
        aiText: `status=${ok ? "ok" : "blocked"} item=${itemId} qa=${qa?.status ?? "NONE"}/${qa?.freshness ?? "MISSING"} leader=${leader?.status ?? "NONE"}/${leader?.freshness ?? "MISSING"}`,
        ...(!ok ? { errorCode: "verdict_not_ready", next: ["补齐新鲜的 QA 与监督官 PASS 验票"] } : {}),
      };
    }
    return fail("item verdict", EXIT_USAGE, `unknown verdict subcommand "${action}"`, "usage", ["hrp item verdict --help"]);
  }

  if (sub === "merge") {
    let parsed;
    try { parsed = parseStrict(rest, { ...COMMON_OPTS, source: { type: "string" } }); } catch (e) { return fail("item merge", EXIT_USAGE, `Usage error: ${e instanceof Error ? e.message : String(e)}`, "usage", ["hrp item --help"]); }
    const itemId = parsed.positionals[0]?.trim() ?? "";
    if (!isValidGovernanceIdentifier(itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS)) return fail("item merge", EXIT_USAGE, "valid <item-id> is required", "usage", ["hrp item --help"]);
    const conn = resolveRelayConnection(parsed.values.server, parsed.values.token, opts);
    if (!conn) return fail("item merge", EXIT_FAIL, "relay server and bearer token required", "auth", ["hrp login"]);
    const repoDir = resolve(parsed.values.repo ?? defaultRepo);
    const rawSource = parsed.values.source?.trim();
    let sourceSha: string | undefined;
    if (rawSource !== undefined) {
      if (!rawSource || rawSource.startsWith("-")) {
        return fail("item merge", EXIT_USAGE, `invalid --source ref "${rawSource}": leading '-' is forbidden`, "usage", ["hrp item merge <item-id> --source <branch>"]);
      }
      if (!isGitWorkingTreeClean(repoDir)) {
        return fail("item merge", EXIT_FAIL, "working tree must be clean before merging --source", "dirty_worktree", ["git status"]);
      }
      const resolvedSha = resolveCommitSha(repoDir, rawSource);
      if (!resolvedSha) return fail("item merge", EXIT_USAGE, `failed to resolve --source commit "${rawSource}"`, "invalid_ref", ["git rev-parse --verify " + rawSource]);
      sourceSha = resolvedSha;
    }

    const effectiveBase = parsed.values.base?.trim() || (sourceSha ? "HEAD" : undefined);
    const gitAudit = auditGitWorkspace({ repoDir, itemId, baseRef: effectiveBase, targetRef: sourceSha ?? parsed.values.target });
    const liveFingerprint = { baseRef: gitAudit.baseRef, headSha: gitAudit.headSha, committedPatchId: gitAudit.committedPatchId, dirtyTreeHash: gitAudit.dirtyTreeHash };
    const res = await governanceHttp<GovernanceMergeGateResult>(
      conn, `${GOVERNANCE_API_PREFIX}/items/${encodeURIComponent(itemId)}/merge-gate`,
      { method: "POST", body: { liveFingerprint, gitAudit }, fetchImpl: opts?.fetchImpl },
    );
    if (!res.ok || !res.data.allowed || !gitAudit.clean) {
      const reasons = !gitAudit.clean
        ? [`待合入分支存在 ${gitAudit.violations.length} 项代码审计违规`, ...(res.data.blockingReasons ?? [])]
        : res.data.blockingReasons?.length ? res.data.blockingReasons : [res.data?.error?.message ?? `HTTP ${res.status}`];
      return fail("item merge", EXIT_FAIL, `Merge blocked for ${itemId}: ${reasons.join("; ")}`, "merge_gate_blocked", ["hrp item audit " + itemId], { allowed: false, gate: res.data, audit: gitAudit, blockingReasons: reasons });
    }
    if (!sourceSha) {
      const text = `Merge gate unlocked for ${itemId} (pass --source <ref> to execute fast-forward merge).`;
      return { exitCode: 0, command: "item merge", payload: { allowed: true, merged: false, gate: res.data }, text, aiText: `status=ok item=${itemId} allowed=true merged=false` };
    }
    const mergeRes = spawnSync("git", ["-c", "core.quotepath=false", "merge", "--ff-only", "--", sourceSha], { cwd: repoDir, encoding: "utf8" });
    if (mergeRes.status !== 0) {
      const errMsg = (mergeRes.stderr || mergeRes.stdout || "git merge --ff-only failed").trim();
      return fail("item merge", EXIT_FAIL, `Fast-forward merge failed: ${errMsg}`, "ff_merge_failed", ["git status"], { allowed: true, merged: false, gate: res.data });
    }
    const text = `Fast-forward merged ${rawSource} (${sourceSha.slice(0, SHORT_LEN)}) for item ${itemId}.`;
    return { exitCode: 0, command: "item merge", payload: { allowed: true, merged: true, sourceRef: rawSource, sourceSha, gate: res.data }, text, aiText: `status=ok item=${itemId} merged=true sha=${sourceSha.slice(0, SHORT_LEN)}` };
  }

  return fail(`item ${sub}`, EXIT_USAGE, `unknown item subcommand "${sub}"`, "usage", ["hrp item --help"]);
}

/** Formats CLI output consistently across `--json` (`ok: false` on failure), `--ai`, and `--human`. */
export function formatItemGovernanceOutput(result: ItemGovernanceCliResult, mode: "json" | "ai" | "human"): string {
  if (mode === "json") {
    const env = buildJsonEnvelope(result.command, result.payload, result.exitCode === 0 ? { ok: true } : {
      ok: false,
      error: { code: result.errorCode ?? "failed", message: result.text },
      next: result.next,
    });
    return JSON.stringify(env, null, 2);
  }
  return mode === "ai" ? result.aiText : result.text;
}

/** CLI adapter mounted in `apps/hostd/src/cli.ts`. */
export async function itemGovernanceCommand(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const lead = extractLeadingOutputFlags(argv);
  const { flags, rest } = extractOutputFlags(lead.rest, { ...leadingFlags, ...lead.flags });
  const ctx = resolveOutputContext(flags);
  const result = await runItemGovernanceCli(rest);
  if (ctx.mode === "json") {
    printJsonEnvelope(result.command, result.payload, result.exitCode === 0 ? { ok: true } : {
      ok: false,
      error: { code: result.errorCode ?? "failed", message: result.text },
      next: result.next,
    });
  } else if (ctx.mode === "ai") {
    console.log(result.aiText);
  } else if (result.exitCode === 0) {
    console.log(result.text);
  } else {
    console.error(result.text);
  }
  if (result.exitCode !== 0) process.exit(result.exitCode);
}
