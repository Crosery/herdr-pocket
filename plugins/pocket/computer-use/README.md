# Computer Use Plugin (`computer-use`, Powered by OpenCU)

> Upstream project: **[Daily-AC/opencu](https://github.com/Daily-AC/opencu)** (`v0.9.2`, **MIT License**, Copyright © 2026 OpenCU contributors)

## Overview

The optional `computer-use` plugin connects Herdr Pocket (`hostd`, CLI `hrp plugin computer-use` / `hrp cu`, MCP proxy `hrp cu mcp`, and the Desktop / H5 / HarmonyOS / Mobile floating mini-window) to the open-source **[Daily-AC/opencu](https://github.com/Daily-AC/opencu)** engine.

- **Off by default** (`plugins.computerUse: false`); the OpenCU runtime is installed on demand into `~/.local/share/herdr-pocket/plugins/computer-use/opencu` (or discovered from an existing local OpenCU installation) with SHA-256 verification and its original MIT `LICENSE` preserved verbatim.
- **Supported targets (all platforms OpenCU supports)**:
  - **macOS (`arm64`, 14+)**: True same-desktop non-focus-stealing background control via PID-targeted events + Accessibility (`CGEventPostToPid` / AX) and optional Virtual Display (`agent_desktop`), plus real-time 60 Hz cursor telemetry via `OPENCU_EVENT_SOCK`.
  - **Windows (`x64`, 10/11)**: Main desktop with 10s human-idle yield + physical `Esc` stop, and true focus-isolated **Agent Desktop** via Windows Child Sessions (`OpenCU.AgentDesktop.exe`, one-time UAC setup).
  - **Linux (`x64`, X11)**: X11 + AT-SPI2 + XTest with 10s human-idle yield and physical `Esc` stop (Wayland/XWayland refused cleanly; optional isolated Xvnc `DISPLAY`).
  - **Android (`API 34+` via ADB)**: Works from macOS (arm64/x64), Windows, and Linux hosts using `opencu-android.jar` over `adb shell` (`app_process`), supporting both Display 0 and an isolated **Virtual Display** (`DISPLAY_STEAL_TOP_FOCUS_DISABLED` + local IME) with triple Volume-Down hardware emergency stop.
- **Live Floating Mini-Window (PiP)**: Streams live window/display video frames with smooth virtual mouse glide & click animations (no trail lines) and 1-click **Takeover**, **Hand Back to AI**, and **Emergency Stop** controls across Desktop, H5, HarmonyOS NEXT, and Native Mobile.

## Attribution & License Boundary

- Herdr Pocket's integration wrapper (`apps/hostd/src/computerUse*.ts`, protocol, CLI, UI) is licensed under **AGPL-3.0-only**.
- Upstream **OpenCU** (`https://github.com/Daily-AC/opencu`) is licensed under the **MIT License** and downloaded/executed as an independent external runtime. See root [`THIRD-PARTY-NOTICES.md`](../../../THIRD-PARTY-NOTICES.md).
