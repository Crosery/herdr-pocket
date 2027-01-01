import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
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
import "./styles/partner-phone-bump.css";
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
