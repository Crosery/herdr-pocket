<p align="center">
  <a href="https://atmamis.github.io/atmamis/">
    <img src="docs/readme/logo.png" alt="Atmamis logo" width="96" height="96" />
  </a>
</p>

<h1 align="center">Atmamis</h1>

<p align="center">
  <strong>Follow your coding agents from your phone.</strong><br />
  Check progress across computers and see which tasks need your attention.
</p>

<p align="center">
  <a href="https://atmamis.github.io/atmamis/#pocket-preview"><strong>Try the web app in desktop and phone layouts</strong></a><br />
  Answer a pending request on the phone and watch the same decision appear on the desktop.<br />
  Both views use built-in sample data. No installation or connection to your computers is needed.
</p>

<p align="center">
  <strong>English</strong> &middot;
  <a href="README.zh-CN.md">简体中文</a> &middot;
  <a href="#quickstart">Quickstart</a> &middot;
  <a href="#downloads">Downloads</a> &middot;
  <a href="#upgrading">Upgrading</a> &middot;
  <a href="docs/deploy/README.md">Self-hosting guide</a>
</p>

<p align="center">
  <a href="https://github.com/atmamis/atmamis/releases"><img alt="Latest Release" src="https://img.shields.io/github/v/release/atmamis/atmamis?style=flat-square&label=release&color=111215" /></a>
  <a href="https://github.com/atmamis/atmamis/actions/workflows/ci.yml"><img alt="CI Status" src="https://img.shields.io/github/actions/workflow/status/atmamis/atmamis/ci.yml?branch=main&style=flat-square&label=ci" /></a>
  <a href="LICENSE"><img alt="License AGPL-3.0-only" src="https://img.shields.io/badge/license-AGPL--3.0--only-27272a?style=flat-square" /></a>
  <a href="#downloads"><img alt="Platforms" src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android%20%7C%20HarmonyOS%20NEXT-3f3f46?style=flat-square" /></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/readme/preview-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="docs/readme/preview-light.webp" />
    <img alt="Atmamis workspace across desktop split workbench and mobile client" src="docs/readme/preview-light.webp" width="100%" />
  </picture>
</p>

## Quickstart

**Already have a relay?** Get a one-time invitation from a connected device, or run `atma pair --kind viewer` on a connected computer. [Download a client](#downloads) and scan or paste the invitation. To add a computer that runs agents, go to [step 2](#2-connect-each-computer-that-runs-agents).

**Setting up your first workspace?** You need one relay for the workspace and a host service on each computer that runs agents.

### 1. Set up one relay

For the [Docker and HTTPS setup](docs/deploy/docker.md), point your domain at the Linux server and open ports 80 and 443. Replace `pocket.example.com` in the commands below with your domain. If you cannot open inbound ports, see [Cloudflare Tunnel](docs/deploy/cloudflare-tunnel.md).

```sh
curl -fsSL https://raw.githubusercontent.com/atmamis/atmamis/main/scripts/install-relay.sh | sudo bash -s -- --domain pocket.example.com
```

Save the one-time setup code printed by the installer. It is valid for 30 minutes and only works for the first device.

### 2. Connect each computer that runs agents

Run the installer as your regular user. For the first computer, enter the setup code when prompted. If a device is already paired, approve the computer from that device. See the [host installation guide](docs/deploy/host.md) for other options.

**macOS / Linux:**

```sh
curl -fsSL https://raw.githubusercontent.com/atmamis/atmamis/main/scripts/install-host.sh | bash -s -- --server https://pocket.example.com
```

**Windows (PowerShell):**

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/atmamis/atmamis/main/scripts/install-host.ps1))) -Server https://pocket.example.com
```

### 3. Pair your phone or desktop client

Run `atma pair --kind viewer` on a connected computer. Scan the QR code with the app or paste the invitation link into your client. For browser access, open `https://pocket.example.com/app/` on **your own relay** and follow the pairing prompts.

## Upgrading

- **Computer:** Run `atma update --check` to check for an update, then `atma update` to install it. If downloads are slow, `atma update --probe` compares mirrors.
- **Relay:** If you used the installer above, run `sudo atmamis-relay update` (`sudo herdr-pocket-relay update` on older installations). For other deployment methods, see the [upgrade guide](docs/deploy/updates.md).
- **Coming from Herdr Pocket?** Keep your existing installation. The `hrp` and `herdr-pocket` commands still work alongside `atma`. See [CLI and configuration compatibility](docs/migration/atmamis-cli-compatibility.md) for migration details.

## Downloads

[GitHub Releases](https://github.com/atmamis/atmamis/releases) lists stable builds and previews, release notes and `SHA256SUMS`. Choose your platform and architecture, then check the installation and signing instructions for that release.

The direct links below are pinned to **v0.3.45** and retain the original `herdr-pocket-` filenames.

| Platform | Target / Format | Stable Direct Download | Notes |
| --- | --- | --- | --- |
| **macOS** | Apple Silicon (`arm64`) `.dmg` | [herdr-pocket-0.3.45-macos-arm64.dmg](https://github.com/atmamis/atmamis/releases/download/v0.3.45/herdr-pocket-0.3.45-macos-arm64.dmg) | Notarized Tauri v2 desktop app |
| **macOS** | Intel (`x64`) `.dmg` | [herdr-pocket-0.3.45-macos-x64.dmg](https://github.com/atmamis/atmamis/releases/download/v0.3.45/herdr-pocket-0.3.45-macos-x64.dmg) | Notarized Tauri v2 desktop app |
| **Windows** | `x64` NSIS Installer `.exe` | [herdr-pocket-0.3.45-windows-x64-setup.exe](https://github.com/atmamis/atmamis/releases/download/v0.3.45/herdr-pocket-0.3.45-windows-x64-setup.exe) | Recommended desktop installer |
| **Windows** | `x64` MSI Package `.msi` | [herdr-pocket-0.3.45-windows-x64.msi](https://github.com/atmamis/atmamis/releases/download/v0.3.45/herdr-pocket-0.3.45-windows-x64.msi) | Silent / enterprise rollout |
| **Linux** | `x64` `.AppImage` | [herdr-pocket-0.3.45-linux-x64.AppImage](https://github.com/atmamis/atmamis/releases/download/v0.3.45/herdr-pocket-0.3.45-linux-x64.AppImage) | Portable X11 / Wayland bundle |
| **Linux** | `x64` Debian / Ubuntu `.deb` | [herdr-pocket-0.3.45-linux-x64.deb](https://github.com/atmamis/atmamis/releases/download/v0.3.45/herdr-pocket-0.3.45-linux-x64.deb) | `apt` / `dpkg` package |
| **Android** | `arm64` `.apk` | [herdr-pocket-0.3.45-android-arm64.apk](https://github.com/atmamis/atmamis/releases/download/v0.3.45/herdr-pocket-0.3.45-android-arm64.apk) | Native WebRTC direct link, in-app updates & voice |
| **HarmonyOS NEXT** | `arm64` `.hap` | [herdr-pocket-0.3.45-harmonyos-arm64.hap](https://github.com/atmamis/atmamis/releases/download/v0.3.45/herdr-pocket-0.3.45-harmonyos-arm64.hap) | Stage-model ArkTS shell |
| **iOS** | `arm64` `.ipa` | [herdr-pocket-0.3.45-ios-arm64.ipa](https://github.com/atmamis/atmamis/releases/download/v0.3.45/herdr-pocket-0.3.45-ios-arm64.ipa) | AltStore / SideStore / TrollStore |
| **Relay & Hostd** | Cross-platform `.tar.gz` | [herdr-pocket-0.3.45.tar.gz](https://github.com/atmamis/atmamis/releases/download/v0.3.45/herdr-pocket-0.3.45.tar.gz) | Used by `install-host` & `atma update` |

## Product Tour

| Split Workbench & Space Folders | Space AI Browser | Opt-In Extensions & Plugins |
| :---: | :---: | :---: |
| ![Atmamis Split Workbench](apps/site/public/assets/showcase/desktop-light.webp) | ![Atmamis Space AI Browser](apps/site/public/assets/showcase/browser-ai-light.webp) | ![Atmamis Opt-In Plugins](apps/site/public/assets/showcase/plugins-light.webp) |
| Structured chat, native `xterm` splits, inline diffs, live PiP & Space Folders. | Isolated web spaces with live virtual cursor overlays and 1-click takeover. | Single-window extension hub — AI Browser, OpenCU & webhooks stay `false` by default. |

| Multi-Device Control Plane | Live Browser Hub & Handoff | Xiaoyang Companion & Routines |
| :---: | :---: | :---: |
| ![Atmamis Multi-Device Control Plane](apps/site/public/assets/showcase/ecosystem-hero.webp) | ![Atmamis Browser Spaces Hub](apps/site/public/assets/showcase/ai-browser-portal.webp) | ![Atmamis Xiaoyang Companion](apps/site/public/assets/showcase/xiaoyang-plugins.webp) |
| Desktop, iOS, Android & HarmonyOS NEXT synced over encrypted direct link & self-hosted relay. | Watch every agent click live, pause automatically for SSO/CAPTCHA, and hand control back. | Cloud or local Harness companion with scheduled wake and zero forced plugins. |

## Core Capabilities

| Multi-Device Command | Split Workbench & Worktrees | Space Browser & Cursor Takeover |
| :---: | :---: | :---: |
| ![Xiaoyang Multi-Device Command](apps/site/public/assets/showcase/xiaoyang-command.webp) | ![Xiaoyang Split Workbench](apps/site/public/assets/showcase/xiaoyang-workbench.webp) | ![Xiaoyang Space AI Browser](apps/site/public/assets/showcase/xiaoyang-browser.webp) |
| **Orchestrate every machine.** Monitor `working`, `blocked`, and `done` sessions across Mac, Linux, and Windows from one control plane. | **Native CLI, zero lock-in.** Pair formatted chat with live `xterm`, Git diffs, Space Folders, and isolated Git Worktrees. | **Transparent web automation.** Run isolated browser spaces with visible virtual cursors and instant human takeover. |

| Scheduled Wake & Routines | Live Telemetry & Remote Windows | Pocket Mobile On-the-Go |
| :---: | :---: | :---: |
| ![Xiaoyang Scheduled Routines](apps/site/public/assets/showcase/xiaoyang-calendar.webp) | ![Xiaoyang Hardware Telemetry](apps/site/public/assets/showcase/xiaoyang-telemetry.webp) | ![Xiaoyang Pocket Mobile](apps/site/public/assets/showcase/xiaoyang-mobile.webp) |
| **Xiaoyang remembers & wakes.** Set recurring checks, receive proactive alerts when runs finish or stall, and review daily digests. | **Ports, processes & remote PiP.** Track live dev ports, host quotas, spend, and floating remote windows over encrypted LAN direct links. | **Full control from your phone.** Approve prompts, read transcripts, inspect terminals, or jump into voice calls on iOS, Android & HarmonyOS NEXT. |

## Architecture & Security

```mermaid
flowchart LR
  Clients["Clients: macOS · Windows · Linux · iOS · Android · HarmonyOS NEXT · Web"]
  Relay["Self-Hosted Relay (WSS · Xiaoyang Companion · Calendar · /app)"]
  Hostd["Computer hostd (PTY · Uniflo · Guarded Updater · Portal · Browser)"]
  Agents["CLI Agents: Claude Code · Codex · Gemini CLI · OpenCode · OMP · Shells"]

  Clients <-->|"TLS WebSocket (outbound)"| Relay
  Relay <-->|"TLS WebSocket (outbound, zero open PC ports)"| Hostd
  Clients <-.->|"Encrypted Direct Link (LAN / Tailscale / Native WebRTC)"| Hostd
  Hostd <--> Agents
```

### Repository Layout

| Path | Responsibility |
| --- | --- |
| `packages/protocol` | Versioned wire contracts for devices, agents, transcripts, RPC, streams, direct transport, and workspace calendar sync. |
| `packages/update` | Release manifest verification, mirror probing, and guarded update primitives. |
| `apps/relay` | Node.js + SQLite relay with `SHA-256` hashed device tokens, AES-256-GCM `<db>.key` sealed assistant & web-search configs, scheduled calendar engine, and `/app/` web bundle. |
| `apps/hostd` | Per-computer daemon bridging `hc` PTY sockets, Uniflo transcripts, Git worktrees, guarded self-updates with watchdog rollback, remote window streams, and opt-in browser / OpenCU runtimes. |
| `apps/desktop` | React 19 + Tauri v2 desktop workbench (macOS, Windows, Linux) and shared HarmonyOS web bundle. |
| `apps/mobile` | Expo SDK 58 mobile client (Android & iOS) with native `PocketRtc` encrypted direct transport modules. |
| `apps/harmony` | HarmonyOS NEXT Stage-Model ArkTS shell wrapping `apps/desktop`. |
| `apps/site` | Official landing page built with Vite, Three.js, and GSAP. |
| `tests/` | Cross-package contracts, guardrails, simulations, E2E resilience suites, and executable regression ledgers (`tests/bugs/`). |

### Trust & Security Boundaries

- **Self-hosted control**: All client and host traffic uses TLS in transit (direct LAN and WebRTC links use ChaCha20-Poly1305 / DTLS). When a direct link is unavailable, your self-hosted relay forwards frames in memory rather than blind E2E ciphertext — keeping setup simple so every credential and stream stays on hardware you own.
- **Revocable identity & sealed secrets**: Device tokens are stored exclusively as `SHA-256` hashes; pairing invites are single-use and expire at the time shown; model keys, web-search keys, and webhook secrets are AES-256-GCM sealed at rest and masked on read.
- **Zero-trust plugin defaults**: AI Browser, OpenCU (`computer-use`), `webfetch`, and webhook tools stay disabled (`false`) out of the box; outbound web fetches enforce DNS/IP SSRF blocking against loopback, link-local, and private ranges; human takeover halts agent automation immediately.

<details>
<summary>Opt-in Browser CLI (<code>atma browser</code>) &amp; Xiaoyang Plugins</summary>

Drive Space Browser sessions from scripts or agent hooks once `plugins.aiBrowser` is enabled:

```sh
atma browser status --json
atma browser open http://localhost:3000 --space work --page app
atma browser snapshot --space work --json
atma browser click @e12 --space work --label "Submit login form"
atma browser fill @e14 "hello" --space work
atma browser handoff --space work --reason "Need human SMS verification"
atma browser resume --space work
```

Inspect or steer agents across computers from any paired terminal (`--read-only` and `--allow` supported):

```sh
atma agents
atma read macbook/t42
atma send macbook/t42 "run the regression suite"
atma logs --level warn --follow
```

</details>

## Development & Verification

```sh
pnpm install
pnpm verify:fast        # L1+L2 typecheck & unit suites across workspace, desktop, mobile & Rust
pnpm verify:pr          # Full PR gate: contracts, guardrails, test-guard & hygiene
```

Package-focused checks:

```sh
pnpm typecheck
pnpm --filter @herdr-pocket/relay test
pnpm --filter @herdr-pocket/hostd test
pnpm --dir apps/desktop typecheck && pnpm --dir apps/desktop test
pnpm --dir apps/mobile typecheck
```

See [AGENTS.md](AGENTS.md), [docs/README.md](docs/README.md), [docs/testing-and-verification.md](docs/testing-and-verification.md), and [docs/design/ui-component-rules.md](docs/design/ui-component-rules.md) for architecture guides, verification gates, and UI guardrails.

## Third-Party Credits

- Optional **Computer Use (`computer-use`)** plugin is powered by **[Daily-AC/opencu](https://github.com/Daily-AC/opencu)** (MIT License, Copyright © 2026 OpenCU contributors), downloaded on demand as an external runtime. See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## License

Copyright © 2026 Crosery

Atmamis is released under the [GNU Affero General Public License v3.0 only](LICENSE) (AGPL-3.0-only):

- You may freely use, study, modify and redistribute it, including commercially.
- If you distribute a modified version (an installer, an image, an archive), you must include the complete source under the same license.
- Even if you only deploy a modified relay or app for others to use over a network, without distributing the program, you must make the modified source available to those users. This is where the AGPL is stricter than the GPL.
- You may not fold it, or any part of it, into a closed-source product.
- This license grants no trademark rights to the “Atmamis” name or logo. If you publish a modified version, give it a different name and package name, so nobody mistakes it for the official one.

**Additional permission under AGPL-3.0 section 7.** The website in `apps/site` may be combined with GSAP (distributed under its own “Standard no-charge” license), and the intro video project in `apps/site/video` with Remotion (distributed under the Remotion License), without those libraries falling under the AGPL. They keep their own terms: Remotion, for example, requires a paid company license above a certain team size. Neither library is used by the relay, the computer daemon or the mobile and desktop client apps.
