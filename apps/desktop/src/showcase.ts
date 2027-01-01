import { pairDemo } from "./lib/showcasePair";
import { DEMO_URL } from "./lib/demoIdentity";

// This entry is built exclusively for the static site. The opaque frame gets
// two private storage areas. Never clear, read or overwrite a visitor's vault.
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: key => data.get(String(key)) ?? null,
    setItem: (key, value) => { data.set(String(key), String(value)); },
    key: index => [...data.keys()][index] ?? null,
    removeItem: key => { data.delete(String(key)); },
  };
}

async function start() {
  if (window === parent || window.origin !== "null") return;
  for (const key of ["localStorage", "sessionStorage"]) {
    Object.defineProperty(window, key, { value: memoryStorage() });
  }
  const query = new URLSearchParams(location.search);
  const phone = query.get("layout") === "mobile";
  const theme = query.get("theme") === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = theme;
  // Set the demo identity before importing App: the H5 boot path must never
  // infer a relay from the public site's URL. No real pairing or auth here.
  localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
    theme, onboarding: "done", tutorialStatus: 2, h5LayoutMode: phone ? "mobile" : "desktop",
  }));
  const { mockApi } = await import("./lib/mock");
  const { device, token } = mockApi.pair("", "本地体验", "web");
  localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
    server: DEMO_URL, deviceName: device.name, deviceId: device.id, token,
  }));
  await import("./main");
  const { updateSettings, liveStore, settingsStore } = await import("./lib/store");
  const { openAgentTab, setWorkbenchMode } = await import("./shell/shellStore");
  const { demoQuestion } = await import("./lib/onboarding");
  // Only local, read-only starter commands. No free-form input from the parent
  // and no shell access. Reuse the assistant store so the answer is part of the
  // actual conversation and uses the current demo tasks, files and agents.
  const { sendToAssistant } = await import("./lib/assistant");
  const { resolveStartGuidance } = await import("./lib/assistantStageState");
  async function ask(id: string) {
    const hints = resolveStartGuidance({ hasPriorContext: true });
    const item = hints.kind === "suggestions" && hints.items.find(h => h.id === id);
    if (!item || settingsStore.get().server !== DEMO_URL) return false;
    setWorkbenchMode("assistant", { sync: false });
    await sendToAssistant(item.draft);
    return true;
  }
  function switchView(view: string) {
    if (settingsStore.get().server !== DEMO_URL) return;
    if (view === "light" || view === "dark") return updateSettings({ theme: view });
    if (view === "assistant" || view === "tasks") return setWorkbenchMode(view, { sync: false });
    if (view !== "work" && view !== "terminal") return;
    const agents = Object.values(liveStore.get().agents).flat();
    const key = demoQuestion(true, agents) ?? agents[0]?.key;
    setWorkbenchMode("work", { sync: false });
    if (key && !phone) openAgentTab(key, view === "terminal" ? "term" : "chat", { followSpace: true, activate: true });
  }
  const ready = () => {
    if (!liveStore.get().hasSnapshot || settingsStore.get().server !== DEMO_URL) return;
    stop();
    switchView(query.get("view") ?? "work");
    let paired = false;
    window.addEventListener("message", event => {
      if (event.source === parent && event.origin === location.origin && typeof event.data?.showcase === "string") {
        if (event.data.showcase === "pair" && event.ports[0] && !paired) {
          paired = true;
          pairDemo(mockApi, event.ports[0], agent => {
            if (settingsStore.get().server !== DEMO_URL) return;
            return Object.values(liveStore.get().agents).flat().find(a => a.key === agent)?.deviceId;
          });
        } else if (event.data.showcase === "ask" && typeof event.data.id === "string") {
          const { id } = event.data;
          void ask(id).catch(() => false).then(ok =>
            parent.postMessage({ showcase: "asked", id, ok }, location.origin));
        } else switchView(event.data.showcase);
      }
    });
    window.addEventListener("keydown", event => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) {
        parent.postMessage({ showcase: "escape" }, location.origin);
      }
    });
    parent.postMessage({ showcase: "ready" }, location.origin);
  };
  const stop = liveStore.subscribe(ready);
  ready();
}
void start().catch(error => {
  console.error(error);
  parent.postMessage({ showcase: "error" }, location.origin);
});
