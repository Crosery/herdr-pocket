import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Relay } from "./server.ts";
import { describeSetup } from "./setup.ts";
import { loadModelSetup, loadOfficialServerEnvConfig } from "./config.ts";
import { loadTranscribeSettings } from "./transcribe.ts";
import { setTimeZone } from "./assistant/timezone.ts";
import { usePromptDir } from "./assistant/prompts.ts";
import { parseStunPortEnv, parseStunPublicUrlsEnv } from "./stunReflector.ts";

const env = process.env;
const port = Number(env.POCKET_PORT ?? 7420);
const host = env.POCKET_HOST ?? "0.0.0.0";
const dbPath = resolve(env.POCKET_DB ?? "./data/relay.db");
mkdirSync(dirname(dbPath), { recursive: true });

// Optional: without it the first device uses the one-time setup code printed at startup.
if (env.POCKET_ADMIN_TOKEN && env.POCKET_ADMIN_TOKEN.length < 24) {
  console.error("[relay] POCKET_ADMIN_TOKEN must be at least 24 characters.");
  process.exit(1);
}

// Text model and voice: environment, plus the optional POCKET_CONFIG file (docs/config.md).
const models = loadModelSetup(env);
for (const w of models.warnings) console.warn(`[relay] ${w}`);
if (models.errors.length) {
  for (const e of models.errors) console.error(`[relay] ${e}`);
  process.exit(1);
}
// Dictation (POST /v1/transcribe): its own POCKET_TRANSCRIBE_* service, else the voice/text providers' keys.
const dictation = loadTranscribeSettings(env);
for (const w of dictation.warnings) console.warn(`[relay] ${w}`);
// Times the assistant says and reminders it takes are in this zone (POCKET_TIMEZONE, default Asia/Shanghai).
setTimeZone(models.timeZone);
// Optional: a private folder whose <id>.md files replace the shipped prompts, kept out of the repository.
if (env.POCKET_PROMPTS_DIR?.trim()) {
  const dir = resolve(env.POCKET_PROMPTS_DIR.trim());
  try {
    const used = usePromptDir(dir);
    console.log(`[relay] prompts: ${used.length ? `${used.join(", ")} from ${dir}` : `no <id>.md files in ${dir}, using the shipped ones`}`);
  } catch (e) {
    console.error(`[relay] POCKET_PROMPTS_DIR ${dir}: ${(e as Error).message}`);
    process.exit(1);
  }
}

// Unsent bytes one device socket may hold before the relay sheds its stream events (sendVerdict in server.ts).
const connBufferMb = env.POCKET_CONN_BUFFER_MB?.trim() ? Number(env.POCKET_CONN_BUFFER_MB) : undefined;
if (connBufferMb !== undefined && !(Number.isFinite(connBufferMb) && connBufferMb > 0)) {
  console.error("[relay] POCKET_CONN_BUFFER_MB must be a positive number of megabytes.");
  process.exit(1);
}
const stunPortRaw = env.POCKET_STUN_PORT?.trim();
const stunPort = parseStunPortEnv(stunPortRaw);
if (stunPortRaw && stunPort === undefined) {
  console.error("[relay] POCKET_STUN_PORT must be an integer UDP port in 0..65535.");
  process.exit(1);
}
const stunPublicUrls = parseStunPublicUrlsEnv(env.POCKET_STUN_PUBLIC_URLS);
const official = loadOfficialServerEnvConfig(env);

const relay = new Relay({
  dbPath,
  ...(connBufferMb !== undefined ? { connBufferBytes: Math.round(connBufferMb * 1024 * 1024) } : {}),
  ...(stunPort !== undefined ? { stunPort } : {}),
  ...(env.POCKET_STUN_HOST?.trim() ? { stunHost: env.POCKET_STUN_HOST.trim() } : {}),
  ...(stunPublicUrls.length > 0 ? { stunPublicUrls } : {}),
  official,
  adminToken: env.POCKET_ADMIN_TOKEN,
  publicUrl: env.POCKET_PUBLIC_URL,
  teaFederationHubUrl: env.POCKET_TEA_FEDERATION_HUB,
  trustProxy: env.POCKET_TRUST_PROXY === "1",
  // Text assistant: models tried in order, each at its provider.
  assistant: models.assistant,
  // Whether the assistant asks before acting (typed chats only; calls never wait). The app's Settings can change it.
  assistantConfirm: env.POCKET_ASSISTANT_CONFIRM === "always" ? "always" : "never",
  // Live voice; the key stays here and never reaches the phone.
  live: models.live,
  // Web search & smart fetch engines (OMP-compatible fallback chain; keys stay sealed on relay).
  webSearch: models.webSearch,
  transcribe: dictation.settings,
});
console.log(`[relay] assistant: ${models.summary.assistant.join(", ") || "off"}  voice: ${models.summary.voice ?? "off"}`);

const actual = await relay.listen(port, host);
console.log(`[relay] listening on http://${host}:${actual}  db=${dbPath}`);
// No devices yet: print the one-time code for the first one (also: node src/bootstrap.ts).
const setup = relay.setupCode();
if (setup) console.log(await describeSetup(setup));

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await relay.close();
    process.exit(0);
  });
}
