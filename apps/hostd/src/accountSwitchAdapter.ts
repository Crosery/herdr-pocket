/**
 * Truthful 3-provider account switch adapter & live identity verifier:
 * - Antigravity (`google`): bidirectional 3-file atomic mirror (`antigravity-cli/-unified`,
 *   `antigravity-cli/legacy`, `antigravity/legacy`) + stale session cleanup + dual-env
 *   `agy login --status` verification (default env & `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`).
 * - Codex (`codex`): read-back verification of `~/.codex/auth.json` + detection & graceful
 *   restart (or explicit manual action receipt) for persistent `codex app-server --managed-daemon`.
 * - Claude (`claude`): macOS Keychain-first credential handling + bidirectional atomic sync of
 *   `~/.claude.json -> oauthAccount` + explicit `keychainAclBlocked` surfacing (zero silent swallow).
 */

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { ManagedAccountProvider } from "@herdr-pocket/protocol";
import {
  AGY_LEGACY_TOKEN_FILE,
  AGY_UNIFIED_TOKEN_FILE,
  applyAntigravitySnapshotToLive,
  parseAntigravityTokenPayload,
} from "./accountVaultAgy.ts";
import {
  extractIdentityFromSlotSnapshot,
  normalizeCanonicalEmail,
  safeCanonicalEmailHash,
  type VaultSnapshotLike,
} from "./accountVaultDedup.ts";

const execFileAsync = promisify(execFile);

const MACOS_SECURITY_BIN = "/usr/bin/security";
const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
const KEYCHAIN_EXEC_TIMEOUT_MS = 4_000;
const AGY_STATUS_TIMEOUT_MS = 5_000;
const CODEX_PS_TIMEOUT_MS = 2_000;
const MAX_LOCAL_JSON_BYTES = 2 * 1024 * 1024;
const MAX_SMALL_CRED_BYTES = 512 * 1024;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

const KEYCHAIN_ACL_ERR_RE =
  /user\s+interaction\s+is\s+not\s+allowed|errSecInteractionNotAllowed|errSecAuthFailed|-25308|-25293|access\s+to\s+this\s+item\s+is\s+restricted|authorization\/authentication\s+failed|denied/i;
const KEYCHAIN_ACL_EXIT_CODES = new Set([36, 51, 128]);
const AGY_SIGNED_IN_EMAIL_RE = /signed\s+in\s+as\s+([^\s()<>]+@[^\s()<>]+)/i;
const AGY_UNSUPPORTED_STATUS_RE = /unknown\s+flag|unknown\s+command|unrecognized\s+(?:sub)?command|flag\s+provided\s+but\s+not\s+defined/i;
const CODEX_MANAGED_DAEMON_RE = /\bcodex\b.*\bapp-server\b.*--managed-daemon/i;

export const CLAUDE_JSON_OAUTH_SIBLING_KEY = "claude.json:oauthAccount";

export interface SwitchManualActionItem {
  reason: string;
  agentKeys?: string[];
  hint?: string;
}

export interface KeychainReadOutcome {
  ok: boolean;
  value?: string;
  notFound?: boolean;
  aclBlocked?: boolean;
  error?: string;
}

export class KeychainAclError extends Error {
  readonly aclBlocked = true;
  constructor(message: string) {
    super(message);
    this.name = "KeychainAclError";
  }
}

export interface KeychainBridgeLike {
  read(service: string, account?: string): Promise<string | null>;
  write(service: string, account: string, secret: string): Promise<void>;
  readWithStatus?(service: string, account?: string): Promise<KeychainReadOutcome>;
}

export type AgyLoginStatusExecFn = (
  bin: string,
  args: readonly string[],
  opts: { env: NodeJS.ProcessEnv; timeout: number },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export interface CodexDaemonInfo {
  pid: number;
  command: string;
}

export interface SwitchVerificationResult {
  verified: boolean;
  reason?: string;
  keychainAclBlocked?: boolean;
  manualActionRequired?: SwitchManualActionItem[];
}

export interface SwitchAdapterEnv {
  homeDir: string;
  codexHome: string;
  claudeHome: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  keychain: KeychainBridgeLike;
  currentOsUsername: () => string;
  atomicWrite: (targetPath: string, content: string) => void;
  resolveAgyCliBins: () => string[];
  verifyAgyStatusExec?: AgyLoginStatusExecFn;
  detectCodexDaemons?: () => Promise<CodexDaemonInfo[]>;
  restartCodexDaemon?: (pids: readonly number[]) => Promise<{ restarted: boolean; signaledPids: number[]; error?: string }>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readSmallUtf8(filePath: string, maxBytes = MAX_SMALL_CRED_BYTES): string | null {
  try {
    const st = statSync(filePath, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size === 0 || st.size > maxBytes) return null;
    const raw = readFileSync(filePath, "utf8");
    return raw.trim() ? raw : null;
  } catch {
    return null;
  }
}

export function readSmallCredentialFileUtf8(filePath: string): string | null {
  return readSmallUtf8(filePath, MAX_SMALL_CRED_BYTES);
}

export function ensurePrivateVaultDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: PRIVATE_DIR_MODE });
  try { chmodSync(dirPath, PRIVATE_DIR_MODE); } catch { /* non-POSIX */ }
}

export function atomicWritePrivateVaultFile(targetPath: string, content: string): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const tmpPath = join(dir, `.${Date.now()}-${randomUUID()}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, "wx", PRIVATE_FILE_MODE);
    const buf = Buffer.from(content, "utf8");
    for (let offset = 0; offset < buf.length; ) offset += writeSync(fd, buf, offset, buf.length - offset);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    try { chmodSync(tmpPath, PRIVATE_FILE_MODE); } catch { /* non-POSIX */ }
    renameSync(tmpPath, targetPath);
    try { chmodSync(targetPath, PRIVATE_FILE_MODE); } catch { /* non-POSIX */ }
  } catch (err) {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

export function escapeSecurityInteractiveArg(val: string): string {
  if (/[\r\n\0]/.test(val)) throw new Error("invalid keychain argument: control characters are forbidden");
  return `'${val.replace(/'/g, "'\\''")}'`;
}

export function createDefaultMacosKeychainBridge(): KeychainBridgeLike {
  return {
    readWithStatus(service: string, account?: string): Promise<KeychainReadOutcome> {
      return readMacosKeychainWithStatus(service, account);
    },
    async read(service: string, account?: string): Promise<string | null> {
      const res = await readMacosKeychainWithStatus(service, account);
      return res.ok ? (res.value ?? null) : null;
    },
    async write(service: string, account: string, secret: string): Promise<void> {
      const hexSecret = Buffer.from(secret, "utf8").toString("hex");
      const cmdLine = `add-generic-password -U -a ${escapeSecurityInteractiveArg(account)} -s ${escapeSecurityInteractiveArg(service)} -X ${hexSecret}\n`;
      await new Promise<void>((resolve, reject) => {
        const child = spawn(MACOS_SECURITY_BIN, ["-i"], { stdio: ["pipe", "ignore", "pipe"] });
        let stderr = "";
        let settled = false;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err); else resolve();
        };
        const timer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
          finish(new KeychainAclError("macOS 钥匙串写入超时（可能需要本机解锁或授权访问）"));
        }, KEYCHAIN_EXEC_TIMEOUT_MS);
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => { if (stderr.length < 4096) stderr += chunk; });
        child.on("error", (err) => finish(err));
        child.on("close", (code) => {
          if (code === 0) finish();
          else if (isKeychainAclErrorMessage(stderr, code)) {
            finish(new KeychainAclError(`macOS 钥匙串拒绝后台写入（exit ${code}）：${stderr.trim() || "access denied"}`));
          } else {
            finish(new Error(`macOS Keychain write failed (exit ${code}): ${stderr.trim() || "unknown"}`));
          }
        });
        child.stdin.end(cmdLine, "utf8");
      });
    },
  };
}

export function parseMaybeHexKeychainJson(raw: string): { text: string; parsed: Record<string, unknown> } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SMALL_CRED_BYTES * 2) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) return { text: trimmed, parsed };
  } catch {
    if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
      try {
        const decoded = Buffer.from(trimmed, "hex").toString("utf8").trim();
        const parsed: unknown = JSON.parse(decoded);
        if (isRecord(parsed)) return { text: decoded, parsed };
      } catch { return null; }
    }
  }
  return null;
}

export function extractJwtIdentityFields(token: unknown): { rawEmail?: string; upstreamId?: string; plan?: string } {
  if (typeof token !== "string") return {};
  const parts = token.trim().split(".");
  if (parts.length < 2) return {};
  const b64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(`${b64}${pad}`, "base64").toString("utf8"));
    if (!isRecord(parsed)) return {};
    payload = parsed;
  } catch { return {}; }
  const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const authNs = isRecord(payload["https://api.openai.com/auth"]) ? payload["https://api.openai.com/auth"] : null;
  const profileNs = isRecord(payload["https://api.openai.com/profile"]) ? payload["https://api.openai.com/profile"] : null;
  const rawEmail = nonEmpty(payload.email) ?? nonEmpty(profileNs?.email) ?? nonEmpty(payload.preferred_username);
  const upstreamId = nonEmpty(authNs?.chatgpt_account_id) ?? nonEmpty(authNs?.user_id) ?? nonEmpty(payload.chatgpt_account_id) ?? nonEmpty(payload.account_id) ?? nonEmpty(payload.sub);
  const plan = nonEmpty(authNs?.chatgpt_plan_type) ?? nonEmpty(payload.plan_type) ?? nonEmpty(payload.plan);
  return { ...(rawEmail ? { rawEmail } : {}), ...(upstreamId ? { upstreamId } : {}), ...(plan ? { plan } : {}) };
}

export function isKeychainAclErrorMessage(stderrOrMsg: string, exitCode?: number | null): boolean {
  if (typeof exitCode === "number" && KEYCHAIN_ACL_EXIT_CODES.has(exitCode)) return true;
  return KEYCHAIN_ACL_ERR_RE.test(stderrOrMsg);
}

/**
 * Non-interactive macOS Keychain read that captures stderr so ACL denial (`-25308` /
 * `User interaction is not allowed`) is surfaced honestly instead of silently returning `null`.
 */
export function readMacosKeychainWithStatus(
  service: string,
  account?: string,
): Promise<KeychainReadOutcome> {
  const args = ["find-generic-password", "-s", service];
  if (account) args.push("-a", account);
  args.push("-w");
  return new Promise<KeychainReadOutcome>((resolve) => {
    const child = spawn(MACOS_SECURITY_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (res: KeychainReadOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      finish({ ok: false, aclBlocked: true, error: "macOS 钥匙串读取超时（可能需要本机解锁或授权访问）" });
    }, KEYCHAIN_EXEC_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length + chunk.length <= MAX_SMALL_CRED_BYTES * 2) stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk;
    });
    child.on("error", (err) => finish({ ok: false, error: err.message }));
    child.on("close", (code) => {
      if (code === 0 && stdout.trim()) {
        finish({ ok: true, value: stdout.trim() });
      } else if (code === 44 || /could not be found in the keychain/i.test(stderr)) {
        finish({ ok: false, notFound: true });
      } else if (isKeychainAclErrorMessage(stderr, code)) {
        finish({ ok: false, aclBlocked: true, error: "macOS 钥匙串拒绝后台读取 Claude 凭据（需在钥匙串中允许访问）" });
      } else {
        finish({ ok: false, error: stderr.trim() || `security exited with ${code ?? "null"}` });
      }
    });
  });
}

/** Reads the `oauthAccount` object from `~/.claude.json` if present (never mutates file). */
export function readClaudeJsonOAuthAccount(homeDir: string): Record<string, unknown> | null {
  const raw = readSmallUtf8(join(homeDir, ".claude.json"), MAX_LOCAL_JSON_BYTES);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) && isRecord(parsed.oauthAccount) ? parsed.oauthAccount : null;
  } catch {
    return null;
  }
}

/**
 * Atomically updates ONLY the `oauthAccount` subtree inside `~/.claude.json`,
 * preserving every unrelated Claude Code preference/project key intact.
 */
export function writeClaudeJsonOAuthAccount(
  homeDir: string,
  oauthAccount: Record<string, unknown> | null,
  atomicWrite: (targetPath: string, content: string) => void,
): void {
  const claudeJsonPath = join(homeDir, ".claude.json");
  const raw = readSmallUtf8(claudeJsonPath, MAX_LOCAL_JSON_BYTES);
  let root: Record<string, unknown> = {};
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) root = parsed;
    } catch {
      // Do not overwrite a corrupted user `.claude.json` when we have nothing to set.
      if (!oauthAccount) return;
    }
  } else if (!oauthAccount) {
    return;
  }
  if (oauthAccount) {
    root.oauthAccount = oauthAccount;
  } else {
    delete root.oauthAccount;
  }
  atomicWrite(claudeJsonPath, JSON.stringify(root, null, 2));
}

/** Re-exports the bidirectional 3-file Antigravity mirror from `accountVaultAgy.ts` (single source of truth). */
export const applyAntigravitySnapshotMirror = applyAntigravitySnapshotToLive;

/** Applies a vaulted Claude snapshot (macOS Keychain-first + `~/.claude.json -> oauthAccount` bidirectional sync). */
export async function applyClaudeSnapshotBidirectional(
  ctx: SwitchAdapterEnv,
  snap: VaultSnapshotLike,
): Promise<void> {
  const credFilePath = join(ctx.claudeHome, ".credentials.json");
  if (ctx.platform === "darwin") {
    const acct = snap.keychainAccount || ctx.currentOsUsername();
    try {
      await ctx.keychain.write(CLAUDE_KEYCHAIN_SERVICE, acct, snap.rawContent);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isKeychainAclErrorMessage(msg)) {
        throw new KeychainAclError(`macOS 钥匙串拒绝写入 Claude 凭据：${msg}`);
      }
      throw err;
    }
    if (existsSync(credFilePath)) {
      ctx.atomicWrite(credFilePath, snap.rawContent);
    }
  } else {
    ctx.atomicWrite(credFilePath, snap.rawContent);
  }

  const sibOauthRaw = snap.siblings?.[CLAUDE_JSON_OAUTH_SIBLING_KEY];
  if (typeof sibOauthRaw === "string") {
    try {
      const parsed: unknown = JSON.parse(sibOauthRaw);
      if (isRecord(parsed)) writeClaudeJsonOAuthAccount(ctx.homeDir, parsed, ctx.atomicWrite);
    } catch {
      // Ignore malformed sibling JSON.
    }
  } else {
    // If live `~/.claude.json` belongs to a different account than the target snapshot, clear stale oauthAccount.
    const existingOauth = readClaudeJsonOAuthAccount(ctx.homeDir);
    if (existingOauth) {
      const existingEmail = normalizeCanonicalEmail(existingOauth.emailAddress ?? existingOauth.email);
      const targetId = extractIdentityFromSlotSnapshot("claude", snap);
      if (existingEmail && targetId.rawEmail && existingEmail !== targetId.rawEmail) {
        writeClaudeJsonOAuthAccount(ctx.homeDir, null, ctx.atomicWrite);
      }
    }
  }
}

async function defaultExecAgyStatus(
  bin: string,
  args: readonly string[],
  opts: { env: NodeJS.ProcessEnv; timeout: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, [...args], {
      env: opts.env,
      timeout: opts.timeout,
      maxBuffer: 256 * 1024,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : (e.message ?? ""),
    };
  }
}

async function defaultDetectCodexDaemons(platform: NodeJS.Platform): Promise<CodexDaemonInfo[]> {
  if (platform === "win32" || process.env.NODE_TEST_CONTEXT) return [];
  try {
    const { stdout } = await execFileAsync("ps", ["-eo", "pid=,args="], { timeout: CODEX_PS_TIMEOUT_MS, maxBuffer: 512 * 1024 });
    const found: CodexDaemonInfo[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      const cmd = m[2]!.trim();
      if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && CODEX_MANAGED_DAEMON_RE.test(cmd)) {
        found.push({ pid, command: cmd });
      }
    }
    return found;
  } catch {
    return [];
  }
}

async function defaultRestartCodexDaemon(pids: readonly number[]): Promise<{ restarted: boolean; signaledPids: number[]; error?: string }> {
  const signaled: number[] = [];
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
      signaled.push(pid);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") {
        return { restarted: false, signaledPids: signaled, error: err instanceof Error ? err.message : String(err) };
      }
    }
  }
  return { restarted: signaled.length > 0, signaledPids: signaled };
}

/**
 * Post-switch live identity verification for all 3 providers.
 * Guarantees we NEVER report a fake `ok: true` when on-disk files, Keychain, or CLI status
 * still resolve to the old account.
 */
export async function verifyPostSwitchLiveIdentity(
  ctx: SwitchAdapterEnv,
  provider: ManagedAccountProvider,
  targetSnap: VaultSnapshotLike,
): Promise<SwitchVerificationResult> {
  const expected = extractIdentityFromSlotSnapshot(provider, targetSnap);

  if (provider === "google") {
    const cliUnified = join(ctx.homeDir, ".gemini", "antigravity-cli", AGY_UNIFIED_TOKEN_FILE);
    const cliLegacy = join(ctx.homeDir, ".gemini", "antigravity-cli", AGY_LEGACY_TOKEN_FILE);
    const legacyOld = join(ctx.homeDir, ".gemini", "antigravity", AGY_LEGACY_TOKEN_FILE);

    // Step 1: Deterministic 3-file readback check.
    let matchedAnyEmail = !expected.canonicalEmailHash;
    for (const filePath of [cliUnified, cliLegacy, legacyOld]) {
      const diskRaw = readSmallUtf8(filePath);
      if (!diskRaw) {
        return { verified: false, reason: `Antigravity 凭据文件回读为空：${basename(filePath)}` };
      }
      if (expected.canonicalEmailHash) {
        const parsed = parseAntigravityTokenPayload(diskRaw);
        const diskHash = safeCanonicalEmailHash("google", parsed.rawEmail);
        if (diskHash && diskHash !== expected.canonicalEmailHash) {
          return { verified: false, reason: `Antigravity 文件 ${basename(filePath)} 回读仍为旧账号，已触发回滚` };
        }
        if (diskHash === expected.canonicalEmailHash) matchedAnyEmail = true;
      }
    }
    if (!matchedAnyEmail) {
      return { verified: false, reason: "Antigravity 三端凭据回读未匹配到目标账号身份" };
    }

    // Step 2: Dual-env `agy login --status` live verification (production hosts or injected test runner).
    const shouldRunCli = Boolean(ctx.verifyAgyStatusExec) || !process.env.NODE_TEST_CONTEXT;
    if (shouldRunCli && expected.canonicalEmailHash) {
      const bins = ctx.resolveAgyCliBins();
      const bin = bins[0];
      if (bin) {
        const runner = ctx.verifyAgyStatusExec ?? defaultExecAgyStatus;
        const baseEnv: NodeJS.ProcessEnv = { ...ctx.env, HOME: ctx.homeDir, USERPROFILE: ctx.homeDir };
        delete baseEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
        const modes: Array<{ label: string; env: NodeJS.ProcessEnv }> = [
          { label: "默认环境", env: baseEnv },
          { label: "强制文件存储", env: { ...baseEnv, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" } },
        ];
        for (const mode of modes) {
          const out = await runner(bin, ["login", "--status"], { env: mode.env, timeout: AGY_STATUS_TIMEOUT_MS });
          const combined = `${out.stdout}\n${out.stderr}`;
          if (AGY_UNSUPPORTED_STATUS_RE.test(combined) || /ENOENT/i.test(combined)) break;
          if (out.exitCode !== 0) {
            return { verified: false, reason: `agy login --status（${mode.label}）未检测到已登录态，已自动回滚` };
          }
          const emailMatch = AGY_SIGNED_IN_EMAIL_RE.exec(combined);
          if (emailMatch?.[1]) {
            const liveHash = safeCanonicalEmailHash("google", emailMatch[1]);
            if (liveHash && liveHash !== expected.canonicalEmailHash) {
              return { verified: false, reason: `agy login --status（${mode.label}）仍指向旧账号，已自动回滚` };
            }
          }
        }
      }
    }
    return { verified: true };
  }

  if (provider === "codex") {
    const authPath = join(ctx.codexHome, "auth.json");
    const diskRaw = readSmallUtf8(authPath);
    if (!diskRaw || diskRaw !== targetSnap.rawContent) {
      const diskId = diskRaw ? extractIdentityFromSlotSnapshot("codex", { ...targetSnap, rawContent: diskRaw }) : null;
      const sameAccount = Boolean(
        diskId &&
        ((expected.upstreamAccountId && diskId.upstreamAccountId === expected.upstreamAccountId) ||
          (expected.canonicalEmailHash && diskId.canonicalEmailHash === expected.canonicalEmailHash)),
      );
      if (!sameAccount) {
        return { verified: false, reason: "Codex auth.json 回读与目标账号不一致（可能被后台守护进程覆写）" };
      }
    }

    const manualActionRequired: SwitchManualActionItem[] = [];
    const daemons = await (ctx.detectCodexDaemons ? ctx.detectCodexDaemons() : defaultDetectCodexDaemons(ctx.platform));
    if (daemons.length > 0) {
      const pids = daemons.map((d) => d.pid);
      const restartRes = await (ctx.restartCodexDaemon ? ctx.restartCodexDaemon(pids) : defaultRestartCodexDaemon(pids));
      if (!restartRes.restarted || restartRes.error) {
        manualActionRequired.push({
          reason: "codex_managed_daemon_active",
          hint: `检测到 ${daemons.length} 个常驻 codex app-server 守护进程未自动重载，请重启 Codex 应用或终端以确保新账号生效`,
        });
      }
    }
    return { verified: true, ...(manualActionRequired.length > 0 ? { manualActionRequired } : {}) };
  }

  // Claude verification
  if (ctx.platform === "darwin") {
    const outcome: KeychainReadOutcome = ctx.keychain.readWithStatus
      ? await ctx.keychain.readWithStatus(CLAUDE_KEYCHAIN_SERVICE)
      : await ctx.keychain.read(CLAUDE_KEYCHAIN_SERVICE).then((v): KeychainReadOutcome => (v ? { ok: true, value: v } : { ok: false, notFound: true }));
    if (!outcome.ok) {
      return {
        verified: false,
        ...(outcome.aclBlocked ? { keychainAclBlocked: true } : {}),
        reason: outcome.aclBlocked
          ? "macOS 钥匙串拒绝后台校验 Claude 凭据（请在本机钥匙串授予访问权限）"
          : "Claude 钥匙串凭据回读为空",
      };
    }
    if (outcome.value !== targetSnap.rawContent) {
      const liveId = extractIdentityFromSlotSnapshot("claude", { ...targetSnap, rawContent: outcome.value ?? "" });
      if (expected.canonicalEmailHash && liveId.canonicalEmailHash && liveId.canonicalEmailHash !== expected.canonicalEmailHash) {
        return { verified: false, reason: "Claude 钥匙串回读仍指向旧账号" };
      }
    }
  } else {
    const diskRaw = readSmallUtf8(join(ctx.claudeHome, ".credentials.json"));
    if (!diskRaw || diskRaw !== targetSnap.rawContent) {
      return { verified: false, reason: "Claude .credentials.json 回读与目标账号不一致" };
    }
  }

  const sibOauthRaw = targetSnap.siblings?.[CLAUDE_JSON_OAUTH_SIBLING_KEY];
  if (typeof sibOauthRaw === "string" && expected.canonicalEmailHash) {
    const liveOauth = readClaudeJsonOAuthAccount(ctx.homeDir);
    const liveEmail = normalizeCanonicalEmail(liveOauth?.emailAddress ?? liveOauth?.email);
    const liveHash = safeCanonicalEmailHash("claude", liveEmail);
    if (!liveHash || liveHash !== expected.canonicalEmailHash) {
      return { verified: false, reason: "~/.claude.json oauthAccount 回读与目标 Claude 账号不一致" };
    }
  }
  return { verified: true };
}
