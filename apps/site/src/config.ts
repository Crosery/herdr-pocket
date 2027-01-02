// Single source of truth for repository URLs, video streams, and shell commands.

const repo = "atmamis/atmamis";
const raw = `https://raw.githubusercontent.com/${repo}/main`;

export const SITE = {
  name: "Atmamis",
  repo,
  latestVersion: "0.3.46-beta.34",
  stableVersion: "0.3.45",
  githubUrl: `https://github.com/${repo}`,
  releasesUrl: `https://github.com/${repo}/releases`,
  docsUrl: `https://github.com/${repo}#readme`,
  issuesUrl: `https://github.com/${repo}/issues`,
  licenseUrl: `https://github.com/${repo}/blob/main/LICENSE`,
  opencuUrl: "https://github.com/Daily-AC/opencu",
  /** Relative paths so the build works at "/" or any subpath. */
  video: {
    /** HLS, 720p and 1080p60 with stereo AAC audio in 4-second segments. */
    hls: "video/hls/master.m3u8",
    /** Progressive 720p30 H.264/AAC faststart fallback when HLS is unsupported or stalls. */
    mp4: "video/intro-720p.mp4",
    poster: "video/intro-poster.webp",
  },
  /** Shown in commands until the visitor enters their own server address. */
  serverPlaceholder: { zh: "<你的服务器地址>", en: "<your-server>" },
  serverStorageKey: "hp-server",
  commands: {
    serverCompose: `mkdir atmamis-relay && cd atmamis-relay\ncurl -fsSLO ${raw}/deploy/docker/compose.yml\ndocker compose up -d\ndocker compose logs relay | grep "setup code"`,
    serverScript: `curl -fsSL ${raw}/scripts/install-relay.sh | sudo bash -s -- --domain {host}`,
    serverCloudflare: `curl -fsSL ${raw}/scripts/install-relay.sh | sudo bash -s -- --tunnel <TUNNEL_TOKEN> --domain {host}`,
    computerInstall: `curl -fsSL ${raw}/scripts/install-host.sh | bash -s -- --server {url}`,
    computerInstallWindows: `& ([scriptblock]::Create((irm ${raw}/scripts/install-host.ps1))) -Server {url}`,
    computerPair: "atma pair",
  },
} as const;

export type Lang = "zh" | "en";
export type CommandKey = keyof typeof SITE.commands;

export interface Server {
  host: string;
  url: string;
}

const EXAMPLE_HOST = /(^|\.)example\.(com|org|net)$/i;

export function parseServer(input: string): Server | null | "invalid" | "example" {
  const text = input.trim();
  if (!text) return null;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text) && !/^https?:\/\//i.test(text)) return "invalid";
  const scheme = /^(https?):\/\//i.exec(text)?.[1].toLowerCase() ?? "https";
  const rest = text.replace(/^https?:\/\//i, "").replace(/\/$/, "");
  if (/[?#/\\]/.test(rest) || !rest || /\s|@/.test(rest)) return "invalid";
  let u: URL;
  try {
    u = new URL(`${scheme}://${rest}`);
  } catch {
    return "invalid";
  }
  const host = u.hostname.replace(/\.$/, "");
  if (!/^(\[[\da-f:.]+\]|[a-z\d-]+(\.[a-z\d-]+)*)$/i.test(host)) return "invalid";
  if (EXAMPLE_HOST.test(host)) return "example";
  return { host, url: `${scheme}://${host}${u.port ? `:${u.port}` : ""}` };
}

export const needsServer = (cmd: string): boolean => /\{(host|url)\}/.test(cmd);

export function fillCommand(cmd: string, server: Server | null, lang: Lang): string {
  const ph = SITE.serverPlaceholder[lang];
  return cmd.replaceAll("{host}", server?.host ?? ph).replaceAll("{url}", server?.url ?? `https://${ph}`);
}

export const commandPrompt = (key: CommandKey): string => (key === "computerInstallWindows" ? "PS>" : "$");

const escHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function commandHtml(cmd: string, prompt: string): string {
  return cmd
    .split("\n")
    .map((line) => {
      const body = line
        .split(/(\s+)/)
        .map((token) =>
          token.trim()
            ? (token.match(/^(?:https?:\/\/)?[^/]+|\/[^/]*/g) ?? [token])
                .map(
                  (part) =>
                    `<span class="cmd-unit">${escHtml(part).replace(
                      /&lt;[^\s&]+&gt;/g,
                      (m) => `<mark class="cmd-ph">${m}</mark>`,
                    )}</span>`,
                )
                .join("<wbr>")
            : token,
        )
        .join("");
      return line.startsWith("  ")
        ? body
        : `<span class="cmd-prompt" aria-hidden="true">${escHtml(prompt)} </span>${body}`;
    })
    .join("\n");
}

/** Direct GitHub Release asset download URL for a pinned version + suffix (e.g. "-macos-arm64.dmg"). */
export function releaseAssetUrl(suffix: string, version: string = SITE.latestVersion): string {
  const clean = version.trim().replace(/^v/i, "") || SITE.latestVersion;
  return `https://github.com/${SITE.repo}/releases/download/v${clean}/atmamis-${clean}${suffix}`;
}

/** A release is usable only when the entire advertised shelf is present.
 * Don't mix a newly created tag with downloads left over from an older one. */
export function completeShelf(version: string, names: Set<string>, suffixes: readonly string[]) {
  return names.has("SHA256SUMS") && suffixes.length > 0 && suffixes.every(
    suffix => names.has(`atmamis-${version}${suffix}`),
  );
}
