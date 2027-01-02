import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { registerMermaidDiagramRenderer } from "./lib/mermaidRendererRegistry";
void import("./components/MermaidDiagramBlock")
  .then(({ MermaidDiagramBlock }) => registerMermaidDiagramRenderer(MermaidDiagramBlock))
  .catch(() => undefined);
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/quotas-pricing.css";
import "./styles/drop-rail.css";
import "./styles/lightbox.css";
import "./styles/live-avatar.css";
import "./styles/tea-house.css";
import "./styles/mermaid.css";
import "./styles/plugin-media.css";
import "./styles/connector-setup-card.css";
import "./styles/assistant-phone.css";
import "./styles/assistant-memo.css";
// These global styles used to enter through the synchronous workspace
// graph. Keep the cascade deterministic (including H5 and first login):
// base → surfaces → polish, regardless of which lazy pane opens first.
import "./styles/ai-browser.css";
import "./styles/browser-recent.css";
import "./styles/browser-hub.css";
import "./styles/session-recovery.css";
import "./styles/agent-error-visibility.css";
import "./styles/btw-slash.css";
import "./styles/runtime-dock.css";
import "./styles/chat-deliverables.css";
import "./styles/media-player.css";
import "./styles/subtask-list.css";
import "./styles/chat-tools.css";
import "./styles/chat-video.css";
import "./styles/chat-stream.css";
import "./styles/file-editor.css";
import "./styles/space-close.css";
import "./styles/file-preview.css";
import "./styles/code-viewer.css";
import "./styles/portal-stage-notice.css";
import "./styles/r3-desktop-h5-layout.css";
import "./styles/create-space.css";
import "./styles/narrow-chat-body.css";
import "./styles/rewind-modal.css";
import "./styles/subagent-composer.css";
import "./styles/terminal.css";
import "./styles/chat-search-target.css";
import "./styles/tutorial.css";
import "./styles/palette-search.css";
import "./styles/bot-collaboration.css";
import "./styles/team-create.css";
import "./styles/assistant-quick-rail.css";
import "./styles/assistant-handoff-motion.css";
import "./styles/assistant-topbar-and-onboarding.css";
import "./styles/models.css";
import "./styles/acp-device-picker.css";
import "./styles/assistant-memory.css";
import "./styles/assistant-memory-studio.css";
import "./styles/phone-team.css";
import "./styles/assistant-stage-clearance.css";
import "./styles/phone-settings-os.css";
import "./styles/phone-feed-cards.css";
import "./styles/phone-sources.css";
import "./styles/phone-memory-os.css";
import "./styles/phone-partner-sheets.css";
import "./styles/partner-phone-bump.css";
import "./styles/phone-invitation.css";
import "./styles/phone-contacts.css";
import "./styles/phone-os-hardware.css";
import "./styles/ai-browser-pip.css";
import "./styles/assistant-thread-suction.css";
import "./styles/topbar-env-popovers.css";
import "./styles/assistant-first-run-guide.css";
import "./styles/collab-model-popover.css";
import "./styles/feishu-bot-binding.css";
import "./styles/collab-bot-stage.css";
import "./styles/assistant-call.css";
import "./styles/compact-trace.css";
import "./styles/standalone-tasks.css";
import "./styles/quota-alert-floating.css";
import "./styles/git.css";
import "./styles/onboarding-unified.css";
import "./styles/shell.css";
import "./styles/entry-polish.css";
import "./styles/host-metrics.css";
import "./styles/welcome.css";
import { App } from "./App";
import "./styles/ui-flagship-polish.css";
import "./styles/radio-tokens.css";
import "./styles/radio-phone.css";
import "./styles/radio-command.css";
import "./styles/radio-hud.css";
import "./styles/radio-pages.css";
import "./styles/assistant-conversation-marks.css";
import "./styles/assistant-compact-header.css";
import "./styles/mobile-tasks.css";
import "./styles/mobile-quick-sessions.css";
import "./styles/chat-craft.css";
import "./styles/collab-bot-spaces.css";
import { appVersion, detectPlatform, installErrorLogging } from "./lib/bridge";
import { installHarmonyBackBridge } from "./lib/harmonyBackBridge";
import { logger } from "./lib/log";

// Uncaught errors and unhandled rejections go to the desktop log (no-op outside the desktop app).
installErrorLogging();
installHarmonyBackBridge();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// After the first paint: how long the window took to show something.
requestAnimationFrame(() =>
  logger.info("app", `ui ready v${appVersion()} ${detectPlatform()} in ${Math.round(performance.now())} ms, ${window.innerWidth}x${window.innerHeight}`),
);
