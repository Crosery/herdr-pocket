#!/usr/bin/env node
import { createServer } from "node:net";
import { existsSync, rmSync } from "node:fs";
import { hostname, platform } from "node:os";
import { parseArgs } from "node:util";
import { WebSocket } from "ws";
import { createInterface } from "node:readline/promises";
import QRCode from "qrcode";
import { parsePairInput, parsePairLink } from "@herdr-pocket/protocol";
import type { Agent, Device, JoinClaim, JoinTicket, LogEntry, PairCode, PairResponse, RpcMethod, ServerFrame } from "@herdr-pocket/protocol";
import { CONFIG_PATH, CONTROL_SOCKET, loadConfig, saveConfig, type HostConfig } from "./config.ts";
import { Host, HOSTD_VERSION } from "./host.ts";
import { IS_WINDOWS } from "./platform.ts";
import { lineSplitter } from "./util.ts";
import { SERVICE_HELP, control as controlAt, serviceCommand } from "./winservice.ts";
import { UPDATE_HELP, currentRegion, updateCommand, versionCommand, watchForUpdates } from "@herdr-pocket/update";
import { CONFIG_HELP, configCommand } from "./configcmd.ts";
import { readUpstreamCache, upstreamCheckEnabled, upstreamLine, watchUpstream } from "./upstream.ts";
import { readHookConfig } from "./portal/shims.ts";
import { AI_BROWSER_SKILL_GUIDE } from "./aiBrowserEngine.ts";
import {
  getBrowserStatus,
  runBrowserAct,
  runBrowserDoctor,
  runBrowserNet,
  runBrowserScript,
  shutdownBrowserPluginCdp,
  usedStandaloneBrowserEngine,
} from "./browserPlugin.ts";

const HELP = `herdr-pocket ${HOSTD_VERSION} — put this computer's herdr agents in your pocket

Setup
  up [<invite link>] [--server <url>] [--code <CODE>] [--name <name>]
        One step: register this computer, then keep it online. With an invite link
        (https://<server>/p/<CODE>) or --server + --code it registers directly;
        with only --server it shows a QR for an already connected phone to scan and
        approve. On a new relay, use the setup code the relay printed at startup.
        Later, plain \`up\` is enough.
  login [<invite link>] [--server <url>] [--code <CODE>] [--name <name>]
        Register only (same options). POCKET_ADMIN_TOKEN, when set, also registers directly.
  run [--read-only] [--allow <deviceId,...>]
        Keep this computer online: publish agents, answer phones and other computers.
  pair  (alias: invite)
        Show a one-time QR + code that adds a phone (scan it) or another computer.
  status    Show login and connection state.
${SERVICE_HELP}

Settings (config.json next to hostd.json, shared with the desktop app; docs/config.md)
${CONFIG_HELP}

Updates
${UPDATE_HELP}

Look and talk (works with any computer on the relay)
  devices                     List paired devices.
  agents [--all]              List agents on every online computer (--all: include shells).
  read <device>/<agent> [--lines N]
  send <device>/<agent> <text...>
  keys <device>/<agent> <key...>     e.g. enter, esc, up, ctrl+c, y

Browser (cross-platform built-in Chromium CDP AI Browser; enable via plugins.aiBrowser)
  browser skill|doctor|status [--json]
  browser run [-e <code>] [--space <id>] [--agent <key>] [--create-key <key>] [--profile-mode persistent|ephemeral] [--timeout <ms>]   (reads stdin when -e omitted)
  browser open|navigate <url> [--space <id>] [--page <label>] [--label <text>] [--agent <key>] [--create-key <key>] [--new-space] [--profile-mode persistent|ephemeral]
  browser back|forward|reload [--space <id>] [--page <label>]
  browser snapshot [--full-page] [--diff] [--subtree <@eN>] [--max-chars N]
  browser click|dblclick|hover <@eN|text=...|css> [--space <id>] [--page <label>]
  browser fill|type|select <target> <value> [--space <id>] [--page <label>]
  browser press <key> [<target>] [--space <id>] [--page <label>]
  browser scroll <deltaY> [<target>] [--space <id>]
  browser wait [--kind url|selector|response|function|load|human|timeout] <value>
  browser verify [--url ...] [--title ...] [--selector ...] [--text ...]
  browser net list|body|wait|clear [--filter <pat>] [--type XHR,Fetch] [--limit N]
  browser eval <js> | fetch <url> [--method POST] [--body ...] | cdp <Method> [json]
  browser screenshot [absPath] [--full-page] | tabs list|open|switch|close [arg]
  browser dialog accept|dismiss [text] | upload <target> <file1,file2>
  browser handoff|takeover|popout|finish [--keep p1,p2] [--reason <text>]

<device> is a device name or id; <agent> is a local id such as t42.

Logs (what the relay, the computers and the phones recorded)
  logs [--since 1h] [--device <name|id>] [--kind <kind>] [--level warn|error]
       [--source relay|host|viewer] [--text <words>] [--limit N] [--follow] [--json]
        kinds: assistant (turns, tools), action, rpc, guard, live, wake, model,
        device, settings, pair, transcribe, or what a computer/phone reported
        (hostd, rpc, link, js, update, config, files, ...).
`;

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "login":
      return login(rest);
    case "up":
      return up(rest);
    case "invite":
      return pair(rest);
    case "run":
      return runDaemon(rest);
    case "pair":
      return pair(rest);
    case "status":
      return status();
    case "service":
      return serviceCommand(rest);
    case "devices":
      return devices();
    case "agents":
      return agents(rest);
    case "read":
    case "send":
    case "keys":
      return talk(cmd, rest);
    case "logs":
      return logs(rest);
    case "open":
      return openPortalCli(rest);
    case "browser":
      return browserCli(rest);
    case "config":
      return configCommand(rest, reportToRelay);
    case "version":
      return versionCommand(rest, { service: "host", bin: "herdr-pocket" });
    case "update":
      return updateCommand(rest, { service: "host", bin: "herdr-pocket" });
    case undefined:
    case "help":
    case "-h":
    case "--help":
      process.stdout.write(HELP);
      return;
    case "-V":
    case "--version":
      console.log(HOSTD_VERSION);
      return;
    default:
      fail(`unknown command: ${cmd}\n\n${HELP}`);
  }
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

/** An invite link (https://<server>/p/<CODE>, or the app's herdrpocket:// form) given as an argument or as --code. */
function inviteFrom(positional: string | undefined, code: string | undefined): { server: string; code: string } | undefined {
  const text = positional ?? (code && code.includes("://") ? code : undefined);
  if (!text) return undefined;
  const link = parsePairLink(text);
  if (!link) fail(`not an invite link: ${text}\nIt looks like https://pocket.example.com/p/MEOW-4821.`);
  return link;
}

const LOGIN_OPTIONS = { server: { type: "string" }, code: { type: "string" }, name: { type: "string" } } as const;

async function login(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: LOGIN_OPTIONS });
  const invite = inviteFrom(positionals[0], values.code);
  // Logging in again on the same relay hands over the old token, so the relay replaces
  // this computer's registration instead of adding a second one.
  const previous = loadConfig();
  const server = normalizeServer(values.server) ?? normalizeServer(invite?.server) ?? previous?.server;
  if (!server) fail("--server <your relay address> is required the first time, e.g. --server pocket.example.com");
  const name = values.name ?? hostname().replace(/\.local$/, "");
  const prevToken = previous?.server === server ? previous.token : undefined;
  let code = invite?.code ?? values.code;
  const admin = process.env.POCKET_ADMIN_TOKEN;
  if (!code && admin) {
    code = (await http<PairCode>(server, "/v1/pair/codes", { token: admin, body: { kind: "host", ttlSec: 120 } })).code;
  }
  // A relay with no devices has nobody to approve a scan: the first device uses its setup code.
  if (!code && (await deviceCount(server)) === 0) code = await askSetupCode(server);
  const r = code
    ? await http<PairResponse>(server, "/v1/pair", { token: prevToken, body: { code, name, kind: "host", platform: platform() } })
    : await joinByScan(server, name, prevToken);
  const cfg: HostConfig = { server, token: r.token, deviceId: r.device.id, name: r.device.name };
  saveConfig(cfg);
  // Fallback for a relay that predates takeover on re-pairing.
  if (previous && previous.server === server && previous.deviceId && previous.deviceId !== cfg.deviceId) {
    await http(server, `/v1/devices/${encodeURIComponent(previous.deviceId)}`, { token: cfg.token, method: "DELETE" }).catch(() => undefined);
  }
  console.log(`✓ "${cfg.name}" is registered (${cfg.deviceId}). Token saved to ${CONFIG_PATH}`);
  if (process.argv[2] !== "up") console.log("  Next: `herdr-pocket run` to bring it online, `herdr-pocket pair` to invite a phone or another computer.");
}

/** Accepts "pocket.example.com" as well as a full URL. */
function normalizeServer(input: string | undefined): string | undefined {
  const s = input?.trim().replace(/\/+$/, "");
  if (!s) return undefined;
  return /^https?:\/\//i.test(s) ? s : `https://${s}`;
}

/** Devices on the relay; null when it cannot be asked. */
async function deviceCount(server: string): Promise<number | null> {
  try {
    return (await http<{ devices?: number }>(server, "/v1/health", {})).devices ?? null;
  } catch {
    return null;
  }
}

/** The relay is brand new: ask for the one-time setup code it printed at startup. */
async function askSetupCode(server: string): Promise<string> {
  const hint = [
    "This relay has no devices yet, so there is no phone to approve this computer.",
    "Use the one-time setup code the relay printed when it started",
    "(on the relay machine, `node apps/relay/src/bootstrap.ts` shows it again).",
  ].join("\n");
  if (!process.stdin.isTTY) fail(`${hint}\n\n  herdr-pocket up --server ${server} --code <CODE>`);
  console.log(`\n${hint}\n`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = (await rl.question("  Setup code (or the setup link): ")).trim();
      if (!answer) fail("no code given.");
      const parsed = parsePairInput(answer);
      if (parsed) return parsed.code;
      console.log("  That does not look like a code. It looks like MEOW-482193.");
    }
  } finally {
    rl.close();
  }
}

/** Short links make small QR codes with big, easy-to-scan squares. */
function terminalQr(text: string): Promise<string> {
  return QRCode.toString(text, { type: "terminal", small: true, errorCorrectionLevel: "L" });
}

/** Ask the relay to let this computer in; a phone that is already connected scans the QR and approves. */
async function joinByScan(server: string, name: string, prevToken?: string): Promise<PairResponse> {
  const t = await http<JoinTicket>(server, "/v1/join", { token: prevToken, body: { name, kind: "host", platform: platform() } });
  console.log(`\n  Scan this with a phone that is already connected: the Herdr Pocket app`);
  console.log(`  (设备 → 扫一扫) or the camera. Then tap 允许加入 to let "${name}" in.\n`);
  console.log(await terminalQr(t.link));
  console.log(`  ${t.link}`);
  console.log(`  Waiting for approval… (expires in ${Math.round((t.expiresAt - Date.now()) / 60000)} min, Ctrl+C to cancel)\n`);
  for (;;) {
    await new Promise((r) => setTimeout(r, 1500));
    let c: JoinClaim;
    try {
      c = await http<JoinClaim>(server, `/v1/join/${t.id}/claim`, { body: { secret: t.secret } });
    } catch (e) {
      // 404: expired or already collected. Anything else (network blip): keep waiting.
      if (Date.now() > t.expiresAt || /过期/.test((e as Error).message)) fail("the request expired before anyone approved it. Run the command again.");
      continue;
    }
    if (c.status === "denied") fail("the request was declined on the phone.");
    if (c.status === "approved") return { device: c.device, token: c.token };
  }
}

async function up(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { ...LOGIN_OPTIONS, "read-only": { type: "boolean", default: false }, allow: { type: "string" } },
  });
  const cfg = loadConfig();
  const invite = inviteFrom(positionals[0], values.code);
  const server = normalizeServer(values.server) ?? normalizeServer(invite?.server);
  if (!cfg || (server && server !== cfg.server)) {
    await login([
      ...(positionals[0] ? [positionals[0]] : []),
      ...(values.server ? ["--server", values.server] : []),
      ...(values.name ? ["--name", values.name] : []),
      ...(values.code ? ["--code", values.code] : []),
    ]);
  } else if (values.code || invite) {
    console.log(`Already registered as "${cfg.name}" on ${cfg.server}; the invite was not used. \`herdr-pocket login <link>\` registers again.`);
  }
  return runDaemon([...(values["read-only"] ? ["--read-only"] : []), ...(values.allow ? ["--allow", values.allow] : [])]);
}

async function pair(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { kind: { type: "string" } } });
  const cfg = needConfig();
  // One invite works for a phone or a computer unless a kind is forced.
  const kind = values.kind === "host" || values.kind === "viewer" ? values.kind : undefined;
  const r = await http<PairCode>(cfg.server, "/v1/pair/codes", { token: cfg.token, body: { kind } });
  const mins = Math.round((r.expiresAt - Date.now()) / 60000);
  console.log(`\n  Invite code:  ${r.code}    (one use, expires in ${mins} min)\n`);
  if (kind !== "host") {
    console.log(await terminalQr(r.link));
    console.log(`  Phone: scan it with the camera or the Herdr Pocket app, or open the link on the phone:`);
    console.log(`  ${r.link}\n`);
  }
  if (kind !== "viewer") console.log(`  Computer:  herdr-pocket up ${r.link}\n`);
}

async function status(): Promise<void> {
  const cfg = loadConfig();
  if (!cfg) {
    console.log("not set up. Run `herdr-pocket up --server <url>`.");
    return;
  }
  console.log(`device   ${cfg.name} (${cfg.deviceId})\nserver   ${cfg.server}`);
  try {
    const h = await http<{ version: string; online: number; devices: number }>(cfg.server, "/v1/health", {});
    console.log(`relay    ok · v${h.version} · ${h.online}/${h.devices} devices online`);
  } catch (e) {
    console.log(`relay    unreachable: ${(e as Error).message}`);
  }
  const daemon = await control({ op: "state" }).catch(() => null);
  console.log(`daemon   ${daemon ? (daemon.connected ? "running, connected" : "running, reconnecting") : "not running"}`);
  if (daemon) console.log(`sources  ${daemon.sources.join(", ") || "none"} · ${daemon.local} local agents`);
  // Newer hc / Herdr app / uniflo releases: the daemon's last check, else what it left in the state folder.
  const cached = daemon?.tools ? undefined : readUpstreamCache();
  console.log(`upstream ${upstreamLine(daemon?.tools ?? (cached ? { ...cached.have, latest: cached.latest } : undefined), upstreamCheckEnabled())}`);
}

// ---------------------------------------------------------------------------
// Daemon
// ---------------------------------------------------------------------------

async function runDaemon(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { "read-only": { type: "boolean", default: false }, allow: { type: "string" } },
  });
  const cfg = needConfig();
  const host = new Host({
    config: cfg,
    readOnly: values["read-only"],
    allow: values.allow?.split(",").map((s) => s.trim()).filter(Boolean),
  });

  // A Unix socket file outlives a crash; a Windows named pipe goes with its process.
  if (IS_WINDOWS || existsSync(CONTROL_SOCKET)) {
    const alive = await control({ op: "state" }).catch(() => null);
    if (alive) fail("herdr-pocket is already running on this computer.");
    if (!IS_WINDOWS) rmSync(CONTROL_SOCKET, { force: true });
  }
  const server = createServer((sock) => {
    sock.on(
      "data",
      lineSplitter(async (line) => {
        let req: any;
        try {
          req = JSON.parse(line);
        } catch {
          return;
        }
        let res: unknown;
        try {
          if (req.op === "state") {
            const agents = [...host.remoteAgents.values()].flat();
            res = {
              ok: true,
              deviceId: host.deviceId,
              connected: host.connected,
              sources: host.sources,
              local: host.agents.length,
              tools: host.tools(),
              devices: [...host.devices.values()],
              agents,
            };
          } else if (req.op === "call") {
            res = { ok: true, result: await host.call(req.to, req.method, req.params) };
          } else if (req.op === "exit") {
            // The Windows service stops the daemon this way (there is no SIGTERM there).
            res = { ok: true };
            setTimeout(() => shutdown(), 50);
          } else res = { ok: false, error: "unknown op" };
        } catch (e) {
          res = { ok: false, error: (e as Error).message };
        }
        sock.end(`${JSON.stringify(res)}\n`);
      }),
    );
    sock.on("error", () => {});
  });
  server.listen(CONTROL_SOCKET);

  await host.start();
  process.on("uncaughtException", (err) => {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    console.error(`[hostd] uncaughtException: ${msg}`);
    host.note("error", "host.crash_guard", `uncaughtException: ${msg.slice(0, 400)}`);
    host.flushLogs();
  });
  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.stack || reason.message : String(reason);
    console.error(`[hostd] unhandledRejection: ${msg}`);
    host.note("error", "host.crash_guard", `unhandledRejection: ${msg.slice(0, 400)}`);
    host.flushLogs();
  });
  const region = currentRegion();
  host.note("info", "update", `downloads: region ${region.region} by ${region.reason}${region.timeZone ? ` (${region.timeZone})` : ""}`, { ...region });
  watchForUpdates((m, data, level) => {
    console.log(`[hostd] ${m}`);
    host.note(level ?? "info", "update", m, data);
  }, "herdr-pocket update");
  // Report only: newer hc / Herdr app / uniflo releases, a few minutes after start, then daily.
  watchUpstream(() => host.checkUpstream());
  const shutdown = () => {
    host.stop();
    server.close();
    if (!IS_WINDOWS) rmSync(CONTROL_SOCKET, { force: true });
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// ---------------------------------------------------------------------------
// Look and talk
// ---------------------------------------------------------------------------

interface State {
  deviceId: string;
  devices: Device[];
  agents: Agent[];
}

async function devices(): Promise<void> {
  const cfg = needConfig();
  const r = await http<{ devices: Device[] }>(cfg.server, "/v1/devices", { token: cfg.token });
  for (const d of r.devices) {
    const me = d.id === cfg.deviceId ? " (this computer)" : "";
    console.log(
      `${d.online ? "●" : "○"} ${d.name}${me}  ${d.kind} · ${d.platform ?? "?"} · ${d.id}${d.online ? "" : ` · last seen ${ago(d.lastSeenAt)}`}`,
    );
  }
}

async function agents(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { all: { type: "boolean", default: false } } });
  const s = await state();
  const byDevice = new Map<string, Agent[]>();
  for (const a of s.agents) if (values.all || !a.isShell) byDevice.set(a.deviceId, [...(byDevice.get(a.deviceId) ?? []), a]);
  if (!byDevice.size) console.log("no agents online.");
  const icon = { working: "◐", blocked: "!", done: "✓", idle: "·", unknown: "?" } as const;
  for (const [id, list] of byDevice) {
    const d = s.devices.find((x) => x.id === id);
    console.log(`\n${d?.name ?? id}${id === s.deviceId ? " (this computer)" : ""}`);
    for (const a of list) {
      console.log(`  ${icon[a.status]} ${a.localId.padEnd(5)} ${a.harness.padEnd(12)} ${a.title ?? a.preview ?? ""}`.slice(0, 120));
    }
  }
}

async function logs(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      since: { type: "string", default: "1h" },
      device: { type: "string" },
      kind: { type: "string" },
      level: { type: "string" },
      source: { type: "string" },
      text: { type: "string" },
      limit: { type: "string", default: "200" },
      follow: { type: "boolean", short: "f", default: false },
      json: { type: "boolean", default: false },
    },
  });
  const cfg = needConfig();
  const query = (after?: number) => {
    const q = new URLSearchParams();
    if (after) q.set("after", String(after));
    else q.set("since", values.since!);
    for (const k of ["device", "kind", "level", "source", "text"] as const) if (values[k]) q.set(k, values[k]!);
    q.set("limit", after ? "1000" : values.limit!);
    return `/v1/logs?${q}`;
  };
  const print = (e: LogEntry) => {
    if (values.json) {
      console.log(JSON.stringify(e));
      return;
    }
    const t = new Date(e.ts).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const who = e.source === "relay" ? "relay" : `${e.source}/${e.deviceName ?? e.device ?? "?"}`;
    const data = e.data ? `  ${Object.entries(e.data).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ")}` : "";
    console.log(`${t} ${e.level.toUpperCase().padEnd(5)} ${who} ${e.kind}: ${e.msg}${data}`);
  };
  let { entries } = await http<{ entries: LogEntry[] }>(cfg.server, query(), { token: cfg.token });
  for (const e of entries) print(e);
  if (!values.follow) {
    if (!entries.length) console.error(`no log lines since ${values.since}.`);
    return;
  }
  let last = entries.length ? entries[entries.length - 1]!.id : 0;
  if (!last) {
    // Nothing yet: follow from the newest line there is.
    const newest = await http<{ entries: LogEntry[] }>(cfg.server, "/v1/logs?since=14d&limit=1", { token: cfg.token });
    last = newest.entries[0]?.id ?? 0;
  }
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    try {
      ({ entries } = await http<{ entries: LogEntry[] }>(cfg.server, query(last), { token: cfg.token }));
    } catch (e) {
      console.error(`(${e instanceof Error ? e.message : String(e)}; retrying)`);
      continue;
    }
    for (const e of entries) print(e);
    if (entries.length) last = entries[entries.length - 1]!.id;
  }
}

async function talk(cmd: "read" | "send" | "keys", argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { lines: { type: "string" } },
  });
  const [target, ...words] = positionals;
  if (!target || !target.includes("/")) fail(`usage: herdr-pocket ${cmd} <device>/<agent> ...`);
  const slash = target.lastIndexOf("/");
  const devName = target.slice(0, slash);
  const local = target.slice(slash + 1);
  const s = await state();
  const d = s.devices.find((x) => x.id === devName) ?? s.devices.find((x) => x.name === devName);
  if (!d) fail(`no device "${devName}". Try \`herdr-pocket devices\`.`);
  if (d.id === s.deviceId) fail("that is this computer: use `hc read/send/keys` directly.");
  const agent = `${d.id}/${local.includes(":") ? local : `hc:${local}`}`;
  let method: RpcMethod;
  let params: unknown;
  if (cmd === "read") {
    method = "terminal.read";
    params = { agent, lines: Number(values.lines ?? 80) };
  } else if (cmd === "send") {
    if (!words.length) fail("nothing to send");
    method = "terminal.send";
    params = { agent, text: words.join(" ") };
  } else {
    if (!words.length) fail("give at least one key");
    method = "terminal.keys";
    params = { agent, keys: words };
  }
  const result = (await callRemote(d.id, method, params)) as { text?: string };
  if (cmd === "read") process.stdout.write(`${result.text ?? ""}\n`);
  else console.log("✓ sent");
}

/** Prefer the running daemon (one relay connection per device); otherwise connect directly. */
async function state(): Promise<State> {
  const viaDaemon = await control({ op: "state" }).catch(() => null);
  if (viaDaemon) return viaDaemon as State;
  return withDirect(async (c) => c.state);
}

async function callRemote(to: string, method: RpcMethod, params: unknown): Promise<unknown> {
  const viaDaemon = await control({ op: "state" }).catch(() => null);
  if (viaDaemon) {
    const r = await control({ op: "call", to, method, params });
    if (!r.ok) fail(r.error);
    return r.result;
  }
  return withDirect((c) => c.call(to, method, params));
}

function control(req: unknown): Promise<any> {
  return controlAt(CONTROL_SOCKET, req);
}

/** Short-lived relay connection used when the daemon isn't running. */
async function withDirect<T>(fn: (c: { state: State; call: (to: string, m: RpcMethod, p: unknown) => Promise<unknown> }) => Promise<T>): Promise<T> {
  const cfg = needConfig();
  const ws = new WebSocket(`${cfg.server.replace(/^http/, "ws")}/v1/ws`, { headers: { Authorization: `Bearer ${cfg.token}` } });
  const pending = new Map<string, (f: Extract<ServerFrame, { type: "rpc_result" }>) => void>();
  const st = await new Promise<State>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("relay did not answer")), 15_000);
    let deviceId = cfg.deviceId;
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as ServerFrame;
      if (f.type === "welcome") deviceId = f.device.id;
      if (f.type === "snapshot") {
        clearTimeout(t);
        resolve({ deviceId, devices: f.devices, agents: f.agents });
      }
      if (f.type === "rpc_result") pending.get(f.id)?.(f);
    });
    ws.on("unexpected-response", (_q, res) => reject(new Error(`relay said ${res.statusCode}`)));
    ws.on("error", reject);
  });
  let n = 0;
  try {
    return await fn({
      state: st,
      call: (to, method, params) =>
        new Promise((resolve, reject) => {
          const id = `cli${++n}`;
          pending.set(id, (f) => (f.error ? reject(new Error(`${f.error.code}: ${f.error.message}`)) : resolve(f.result)));
          ws.send(JSON.stringify({ type: "rpc", id, to, method, params }));
        }),
    });
  } finally {
    ws.close();
  }
}

// ---------------------------------------------------------------------------

/**
 * One line for the relay's log from this CLI (it runs apart from the daemon): best effort, a few
 * seconds at most, never an error. Only when this computer is logged in.
 */
async function reportToRelay(level: "info" | "warn", msg: string, data: Record<string, unknown>): Promise<void> {
  const cfg = loadConfig();
  if (!cfg) return;
  try {
    await fetch(`${cfg.server.replace(/\/+$/, "")}/v1/logs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify({ entries: [{ ts: Date.now(), level, kind: "config", msg, data }] }),
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    /* offline: the setting is saved all the same */
  }
}

async function http<T>(server: string, path: string, init: { token?: string; body?: unknown; method?: string }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(server.replace(/\/+$/, "") + path, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      headers: {
        "Content-Type": "application/json",
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw unreachable(server, e);
  }
  const json = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new Error(json?.error?.message ?? `HTTP ${res.status}`);
  return json as T;
}

/** The example address from the docs, copied as it is. */
function isExampleServer(server: string): boolean {
  try {
    return /(^|\.)example\.(com|org|net)$/i.test(new URL(/^https?:\/\//i.test(server) ? server : `https://${server}`).hostname);
  } catch {
    return false;
  }
}

/** Node only says "fetch failed": name the address and what went wrong. */
function unreachable(server: string, e: unknown): Error {
  if (isExampleServer(server)) {
    return new Error(`${server} is the example address from the docs, not a real relay.\nUse the address of your own relay (the one your phone connects to): --server <your relay>`);
  }
  const err = e as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = err.cause?.code ?? "";
  const detail = `${code} ${err.cause?.message ?? ""}`;
  let host = server;
  try {
    host = new URL(server).host;
  } catch {
    /* keep it as given */
  }
  const why =
    err.name === "TimeoutError" || err.name === "AbortError"
      ? "no answer within 15 s"
      : code === "ENOTFOUND" || code === "EAI_AGAIN"
        ? `the name ${host} does not resolve (a typo, or no DNS record yet)`
        : code === "ECONNREFUSED"
          ? "nothing answers there: is the relay running, and is the port right?"
          : /CERT|SSL|TLS/i.test(detail)
            ? `its HTTPS certificate is not accepted (${detail.trim()})`
            : detail.trim() || err.message || "unknown error";
  return new Error(`cannot reach the relay at ${server}: ${why}`);
}

function needConfig(): HostConfig {
  const c = loadConfig();
  if (!c) fail("not set up. Run `herdr-pocket up --server <url>` first.");
  return c;
}

function ago(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function browserCli(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      space: { type: "string" },
      page: { type: "string" },
      label: { type: "string" },
      reason: { type: "string" },
      keep: { type: "string" },
      json: { type: "boolean" },
      e: { type: "string" },
      eval: { type: "string" },
      timeout: { type: "string" },
      filter: { type: "string" },
      type: { type: "string" },
      limit: { type: "string" },
      kind: { type: "string" },
      status: { type: "string" },
      "include-buffered": { type: "boolean" },
      "include-body": { type: "boolean" },
      "full-page": { type: "boolean" },
      diff: { type: "boolean" },
      subtree: { type: "string" },
      "max-chars": { type: "string" },
      url: { type: "string" },
      title: { type: "string" },
      selector: { type: "string" },
      text: { type: "string" },
      method: { type: "string" },
      body: { type: "string" },
      headers: { type: "string" },
      "snapshot-id": { type: "string" },
      agent: { type: "string" },
      "create-key": { type: "string" },
      "new-space": { type: "boolean" },
      "profile-mode": { type: "string" },
      "profile-id": { type: "string" },
    },
  });
  const subRaw = positionals[0] || "status";
  const sub = subRaw === "goto" ? "navigate" : subRaw === "nodejs" ? "run" : subRaw;
  const timeoutMs = values.timeout ? Number(values.timeout) : undefined;
  const agentKey =
    values.agent?.trim() ||
    process.env.HERDR_AGENT_KEY?.trim() ||
    process.env.HERDR_TERMINAL?.trim() ||
    undefined;
  const createKey = values["create-key"]?.trim() || undefined;
  const profileModeRaw = values["profile-mode"]?.trim();
  if (profileModeRaw && profileModeRaw !== "persistent" && profileModeRaw !== "ephemeral") {
    fail(`unknown --profile-mode: ${profileModeRaw} (expected persistent|ephemeral)`);
  }
  const profileMode = profileModeRaw as "persistent" | "ephemeral" | undefined;
  const profileId = values["profile-id"]?.trim() || undefined;

  try {
    if (sub === "skill" || sub === "guide" || sub === "help") {
      console.log(AI_BROWSER_SKILL_GUIDE);
      return;
    }

    if (sub === "doctor") {
      const doc = await runBrowserDoctor();
      if (values.json) {
        console.log(JSON.stringify(doc, null, 2));
        return;
      }
      console.log(`Platform:       ${doc.platform}`);
      console.log(`Plugin enabled: ${doc.enabled ? "yes" : "no (herdr-pocket config set plugins.aiBrowser true)"}`);
      console.log(`Resident hostd: ${doc.resident ? "connected" : "standalone"}`);
      console.log(`Chromium:       ${doc.chromePath ?? "(not found)"}`);
      console.log(`Headless shell: ${doc.headlessShell ? "yes (zero focus steal)" : "no (--headless=new)"}`);
      console.log(`Headed popout:  ${doc.headedPath ?? "(not found)"}`);
      console.log(`Active spaces:  ${doc.spacesCount}`);
      console.log(`Summary:        ${doc.note}`);
      return;
    }

    if (sub === "status" || sub === "spaces") {
      const status = await getBrowserStatus();
      if (values.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      if (!status.enabled) {
        console.log("AI Browser plugin: disabled (zero-dependency mode).");
        console.log("Enable with: herdr-pocket config set plugins.aiBrowser true");
        return;
      }
      console.log(
        `AI Browser plugin: enabled (${status.backend}${status.resident ? ", resident hostd" : ", standalone"}), spaces=${status.spaces.length}${status.chromePath ? `, chrome=${status.chromePath}` : ""}`,
      );
      for (const sp of status.spaces) {
        console.log(
          `- [${sp.id}] ${sp.name} (${sp.kind}, ownership=${sp.ownership}, net=${sp.networkCount ?? 0})${sp.statusText ? ` · ${sp.statusText}` : ""}`,
        );
        for (const pg of sp.pages) {
          console.log(
            `    ${pg.active ? "*" : " "} ${pg.label}: ${pg.title || "(untitled)"} — ${pg.url}${pg.networkCount ? ` [${pg.networkCount} req]` : ""}`,
          );
        }
      }
      return;
    }

    if (sub === "run") {
      const script =
        values.e ??
        values.eval ??
        (positionals.length > 1 ? positionals.slice(1).join(" ") : !process.stdin.isTTY ? await readAllStdin() : "");
      if (!script.trim()) {
        fail("browser run requires `-e <code>` or script piped via stdin.");
      }
      const res = await runBrowserScript({
        script,
        spaceId: values.space,
        ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
        ...(agentKey ? { agentKey } : {}),
        ...(createKey ? { createKey } : {}),
        ...(profileMode ? { profileMode } : {}),
        ...(profileId ? { profileId } : {}),
      });
      if (values.json) {
        console.log(JSON.stringify(res, null, 2));
        if (!res.ok) process.exitCode = 1;
        return;
      }
      if (res.stdout) console.log(res.stdout);
      if (res.stderr) console.error(res.stderr);
      if (!res.ok) {
        fail(res.error || "browser run failed");
      }
      if (res.result !== undefined && !res.stdout) {
        console.log(typeof res.result === "string" ? res.result : JSON.stringify(res.result, null, 2));
      }
      return;
    }

    if (sub === "net") {
      const netAction = positionals[1] || "list";
      if (netAction === "wait") {
        const pattern = positionals[2] || values.filter || "";
        const res = await runBrowserAct({
          op: "net_wait",
          spaceId: values.space,
          page: values.page,
          filter: pattern,
          ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
          includeBuffered: values["include-buffered"] ?? true,
          includeBody: values["include-body"] ?? true,
          ...(values.status ? { expect: { status: Number(values.status) } } : {}),
          ...(agentKey ? { agentKey } : {}),
        });
        console.log(JSON.stringify(values.json ? res : res.response ?? res, null, 2));
        return;
      }
      if (netAction !== "list" && netAction !== "body" && netAction !== "clear") {
        fail(`unknown browser net action: ${netAction} (expected list|body|wait|clear)`);
      }
      const res = await runBrowserNet({
        spaceId: values.space,
        page: values.page,
        action: netAction,
        ...(netAction === "body" ? { requestId: positionals[2] } : {}),
        ...(values.filter ? { filter: values.filter } : positionals[2] && netAction === "list" ? { filter: positionals[2] } : {}),
        ...(values.type ? { resourceTypes: values.type.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
        ...(values.limit ? { limit: Number(values.limit) } : {}),
      });
      if (values.json || netAction === "body") {
        console.log(JSON.stringify(values.json ? res : res.body ?? res, null, 2));
        return;
      }
      if (netAction === "clear") {
        console.log(`ok cleared network buffer for ${res.spaceId}/${res.page}`);
        return;
      }
      const list = res.requests ?? [];
      console.log(`Captured ${list.length}/${res.total ?? list.length} requests on ${res.spaceId}/${res.page}:`);
      for (const r of list) {
        console.log(
          `  ${r.requestId}  ${(r.method || "GET").padEnd(6)} ${String(r.status ?? "...").padStart(3)}  ${(r.resourceType || "").padEnd(10)} ${r.durationMs !== undefined ? `${r.durationMs}ms`.padStart(6) : "     -"}  ${r.url}`,
        );
      }
      return;
    }

    const opMap = new Set([
      "open",
      "navigate",
      "back",
      "forward",
      "reload",
      "snapshot",
      "click",
      "dblclick",
      "hover",
      "fill",
      "type",
      "select",
      "press",
      "scroll",
      "drag",
      "upload",
      "dialog",
      "wait",
      "verify",
      "eval",
      "fetch",
      "cdp",
      "screenshot",
      "tabs",
      "handoff",
      "takeover",
      "resume",
      "popout",
      "finish",
    ]);
    if (!opMap.has(sub)) {
      fail(`unknown browser subcommand: ${sub}\n\n${HELP}`);
    }
    const op = sub as Parameters<typeof runBrowserAct>[0]["op"];
    const params: Parameters<typeof runBrowserAct>[0] = {
      op,
      spaceId: values.space,
      page: values.page,
      label: values.label,
      reason: values.reason,
      keep: values.keep ? values.keep.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
      ...(values["snapshot-id"] ? { snapshotId: values["snapshot-id"] } : {}),
      ...(agentKey ? { agentKey } : {}),
      ...(createKey ? { createKey } : {}),
      ...(values["new-space"] ? { explicitCreate: true } : {}),
      ...(profileMode ? { profileMode } : {}),
      ...(profileId ? { profileId } : {}),
    };
    if (op === "open" || op === "navigate") {
      params.url = positionals[1] || "about:blank";
    } else if (op === "snapshot") {
      if (values["full-page"]) params.scope = "full_page";
      if (values.diff) params.diff = true;
      if (values.subtree) {
        params.scope = "subtree";
        params.root = values.subtree;
      }
      if (values["max-chars"]) params.maxChars = Number(values["max-chars"]);
    } else if (op === "click" || op === "dblclick" || op === "hover") {
      params.target = positionals[1];
    } else if (op === "fill" || op === "type" || op === "select") {
      params.target = positionals[1];
      params.value = positionals[2] ?? "";
    } else if (op === "press") {
      params.key = positionals[1] || "Enter";
      params.target = positionals[2];
    } else if (op === "scroll") {
      const n = Number(positionals[1] ?? "420");
      params.deltaY = Number.isFinite(n) ? n : 420;
      if (positionals[2]) params.target = positionals[2];
    } else if (op === "drag") {
      params.x = Number(positionals[1]);
      params.y = Number(positionals[2]);
      params.toX = Number(positionals[3]);
      params.toY = Number(positionals[4]);
    } else if (op === "upload") {
      params.target = positionals[1];
      params.files = (positionals[2] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    } else if (op === "dialog") {
      params.accept = positionals[1] !== "dismiss";
      if (positionals[2]) params.promptText = positionals[2];
    } else if (op === "wait") {
      params.waitKind = (values.kind as typeof params.waitKind) || "load";
      params.value = positionals[1];
      if (values.filter) params.filter = values.filter;
      if (values["include-buffered"]) params.includeBuffered = true;
      if (values["include-body"]) params.includeBody = true;
      if (values.status) params.expect = { status: Number(values.status) };
    } else if (op === "verify") {
      params.expect = {
        ...(values.url ? { urlIncludes: values.url } : {}),
        ...(values.title ? { titleIncludes: values.title } : {}),
        ...(values.selector ? { selector: values.selector } : {}),
        ...(values.text ? { textIncludes: values.text } : {}),
      };
    } else if (op === "eval") {
      params.expression = positionals.slice(1).join(" ");
    } else if (op === "fetch") {
      params.url = positionals[1];
      if (values.method) params.method = values.method;
      if (values.body) params.body = values.body;
      if (values.headers) params.headers = JSON.parse(values.headers) as Record<string, string>;
    } else if (op === "cdp") {
      params.cdpMethod = positionals[1];
      if (positionals[2]) params.cdpParams = JSON.parse(positionals[2]) as Record<string, unknown>;
    } else if (op === "screenshot") {
      if (positionals[1]) params.path = positionals[1];
      if (values["full-page"]) params.fullPage = true;
    } else if (op === "tabs") {
      const ta = positionals[1] || "list";
      if (ta !== "list" && ta !== "open" && ta !== "switch" && ta !== "close") {
        fail(`unknown tabs action: ${ta} (expected list|open|switch|close)`);
      }
      params.tabAction = ta;
      if (ta === "open") params.url = positionals[2] || "about:blank";
      else if (positionals[2]) params.page = positionals[2];
    } else if (op === "popout") {
      if (positionals[1]) params.url = positionals[1];
    }

    const res = await runBrowserAct(params);
    if (values.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (res.snapshot) {
      console.log(res.snapshot);
      return;
    }
    if (res.value !== undefined && (op === "eval" || op === "cdp")) {
      console.log(typeof res.value === "string" ? res.value : JSON.stringify(res.value, null, 2));
      return;
    }
    if (res.response) {
      console.log(JSON.stringify(res.response, null, 2));
      return;
    }
    if (res.tabs && op === "tabs") {
      for (const t of res.tabs) {
        console.log(`${t.active ? "*" : " "} ${t.label}: ${t.title || "(untitled)"} — ${t.url}`);
      }
      return;
    }
    if (res.screenshotPath) {
      console.log(`saved screenshot: ${res.screenshotPath}`);
      return;
    }
    console.log(
      `${res.ok ? "ok" : "paused"} space=${res.spaceId} page=${res.page} ownership=${res.ownership}${res.url ? ` url=${res.url}` : ""}${res.note ? ` · ${res.note}` : ""}`,
    );
  } finally {
    if (usedStandaloneBrowserEngine()) {
      await shutdownBrowserPluginCdp();
    }
  }
}

async function openPortalCli(argv: string[]): Promise<void> {
  const hook = readHookConfig();
  if (!hook) fail("hostd portal hook is not running.");
  const res = await fetch(`http://127.0.0.1:${hook.port}/open`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-portal-secret": hook.secret },
    body: JSON.stringify({
      tool: "herdr-pocket-open",
      argv,
      cwd: process.cwd(),
      terminalId: process.env.HERDR_POCKET_TERMINAL || undefined,
      ppid: process.ppid,
    }),
    signal: AbortSignal.timeout(5000),
  });
  const j = (await res.json()) as { handled?: boolean; id?: string };
  if (!j.handled) fail("unable to open portal target.");
  console.log(j.id ?? "ok");
}

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
