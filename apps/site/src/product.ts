import { onLang, t } from "./i18n";
import { slowNetwork } from "./util";

type View = "work" | "assistant" | "terminal" | "tasks";
const chapters: Record<string, View> = { workbench: "work", xiaoyang: "assistant", terminal: "terminal", tasks: "tasks" };

// Use the desktop layout's regular tier, not a phone UI stretched to fit a laptop.
// These are the product QA reference sizes, scaled as a whole, never restyled.
const desktop = { width: 1152, height: 720 };
const mobile = { width: 390, height: 844 };

export function initProduct() {
  const pair = document.querySelector<HTMLElement>("#live-pair")!;
  const anchor = document.querySelector<HTMLElement>("#lab-anchor")!;
  const toggle = document.querySelector<HTMLButtonElement>("#lab-mode")!;
  const expand = document.querySelector<HTMLButtonElement>("#lab-expand")!;
  const reset = document.querySelector<HTMLButtonElement>("#lab-reset")!;
  const dark = matchMedia("(prefers-color-scheme: dark)");
  let theme = dark.matches ? "dark" : "light";
  let expanded = false;
  const controls = Array.from(pair.querySelectorAll<HTMLButtonElement>("[data-surface]"));
  let channel = new MessageChannel();
  const stages = Array.from(document.querySelectorAll<HTMLElement>("[data-product]")).map(host => {
    const phone = host.dataset.product === "mobile";
    const bench = host.dataset.product === "workbench";
    let view: View = "work";
    let frame: HTMLIFrameElement | undefined;
    let ready = false;
    let visible = false;
    let loadTimer: number | undefined;
    const prompts = bench ? Array.from(document.querySelectorAll<HTMLButtonElement>("[data-live-prompt]")) : [];
    const enablePrompts = (active: boolean) => prompts.forEach(btn => btn.disabled = !active);
    enablePrompts(false);
    const status = document.createElement("div");
    status.className = "product-status";
    status.setAttribute("role", "status");
    host.append(status);
    const fit = () => {
      if (!frame || !host.clientWidth || !host.clientHeight) return;
      // Match the app's phone width even inside a smaller bezel. Allow a
      // compact phone when height is constrained, never collapse the chat
      // and decision deck below the small-window QA reference height.
      const size = phone ? {
        width: mobile.width,
        height: Math.max(desktop.height, Math.min(mobile.height, Math.round(
          mobile.width * host.clientHeight / host.clientWidth,
        ))),
      } : desktop;
      const scale = Math.min(host.clientWidth / size.width, host.clientHeight / size.height);
      frame.style.width = size.width + "px";
      frame.style.height = size.height + "px";
      frame.style.transform = "translate(-50%, -50%) scale(" + scale + ")";
    };
    const send = (command: string) => {
      // Sandboxed opaque origins cannot be named. Address only our own
      // WindowProxy, and send only public view names and appearance.
      if (ready) frame?.contentWindow?.postMessage({ showcase: command }, "*");
    };
    const label = () => phone ? t("手机版实操", "Mobile app") : t("桌面版实操", "Desktop app");
    function offer(retry: boolean) {
      status.hidden = false;
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = retry ? t("重新加载", "Retry") : t("加载", "Load") + " " + label();
      button.onclick = start;
      status.replaceChildren(button);
    }
    function start() {
      clearTimeout(loadTimer);
      frame?.remove();
      ready = false;
      status.hidden = false;
      status.textContent = t("正在打开", "Opening ") + label() + "…";
      const url = new URL("product/showcase.html", document.baseURI);
      url.searchParams.set("layout", phone ? "mobile" : "desktop");
      url.searchParams.set("theme", theme);
      url.searchParams.set("view", view);
      frame = document.createElement("iframe");
      frame.title = label();
      frame.referrerPolicy = "no-referrer";
      frame.sandbox.add("allow-scripts");
      frame.src = url.href;
      frame.onerror = () => offer(true);
      const current = frame;
      // The application is lazy loaded. Also recover from an unavailable JS
      // chunk or a 404 HTML response (iframes do not reliably emit error).
      const loadBudget = 30_000; // same cold-browser budget as release QA
      loadTimer = window.setTimeout(() => { if (frame === current && !ready) offer(true); }, loadBudget);
      host.append(frame);
      fit();
    }
    window.addEventListener("message", event => {
      if (!frame || event.source !== frame.contentWindow || event.origin !== "null") return;
      switch (event.data?.showcase) {
        case "ready":
          if (ready) return;
          clearTimeout(loadTimer);
          ready = true;
          status.hidden = true;
          host.dataset.ready = "true";
          send(theme);
          if (bench) { send(view); enablePrompts(true); }
          else {
            // One channel per run. MessagePort queues the first device's
            // actions until the visitor opens the other one on a small screen.
            const port = phone ? channel.port1 : channel.port2;
            frame.contentWindow?.postMessage({ showcase: "pair" }, "*", [port]);
          }
          break;
        case "asked":
          if (bench && ready) {
            enablePrompts(true);
            host.dispatchEvent(new CustomEvent("product-answered", { detail: event.data }));
          }
          break;
        case "error": offer(true); break;
        case "escape": if (expanded) fullscreen(false); break;
      }
    });
    if (bench) host.addEventListener("product-ask", event => {
      if (!ready || !frame) return;
      enablePrompts(false);
      frame.contentWindow?.postMessage({ showcase: "ask", id: (event as CustomEvent).detail }, "*");
    });
    const load = () => {
      if (visible && host.clientWidth && !frame) {
        if (slowNetwork()) offer(false);
        else start();
      }
    };
    new ResizeObserver(() => { load(); fit(); }).observe(host);
    new IntersectionObserver(entries => {
      visible = entries[entries.length - 1].isIntersecting;
      load();
    }).observe(host);
    host.addEventListener("product-view", e => {
      view = chapters[(e as CustomEvent).detail] ?? "work";
      send(view);
    });
    onLang(() => {
      if (frame) frame.title = label();
      if (!ready && status.querySelector("button")) offer(!!frame);
    });
    return { send, fit, reset() {
      // Reset is an explicit request, including just after leaving fullscreen.
      // Intersection callbacks can still describe a previously hidden surface.
      // Preserve the independent workspace and its assistant conversation below.
      if (bench) return;
      clearTimeout(loadTimer);
      const restart = frame && host.clientWidth > 0;
      frame?.remove();
      frame = undefined;
      ready = false;
      delete host.dataset.ready;
      if (restart) start();
      else load();
    } };
  });

  function labels() {
    const caption = pair.querySelector<HTMLElement>("#lab-caption")!;
    caption.textContent = t("试试在手机上回答「需要你」，看电脑同步。", "Answer a request on the phone and watch the desktop.");
    const set = (el: HTMLButtonElement, text: string) => {
      el.setAttribute("aria-label", text);
      el.title = text;
      el.querySelector("span")!.textContent = text;
    };
    set(toggle, theme === "light" ? t("深色", "Dark") : t("浅色", "Light"));
    set(expand, expanded ? t("返回官网", "Back to site") : t("全屏体验", "Expand"));
    expand.querySelector("path")!.setAttribute("d", expanded ? "M5 5l14 14M5 19 19 5" : "M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6");
    pair.dataset.mode = theme;
    toggle.setAttribute("aria-pressed", String(theme === "dark"));
    expand.setAttribute("aria-expanded", String(expanded));
  }
  function fullscreen(open: boolean) {
    // Reparenting an iframe reloads its entire browsing context on some engines.
    if (open && !controls.some(button => button.offsetWidth)) {
      pair.dataset.device = "desk";
      controls.forEach(btn => btn.setAttribute("aria-pressed", String(btn.dataset.surface === "desk")));
    }
    expanded = open;
    anchor.style.height = open ? pair.offsetHeight + "px" : "";
    pair.toggleAttribute("data-expanded", open);
    for (const el of document.querySelectorAll<HTMLElement>("header.nav, main > :not(#pocket-preview), footer")) {
      el.inert = open;
    }
    labels();
    stages.forEach(stage => stage.fit());
    expand.focus({ preventScroll: true });
  }
  const resize = () => {
    if (!expanded) anchor.style.setProperty("--lab-top", (anchor.getBoundingClientRect().top + scrollY) + "px");
  };
  new ResizeObserver(resize).observe(document.querySelector(".hero")!);
  resize();
  reset.addEventListener("click", () => {
    channel = new MessageChannel();
    stages.forEach(s => s.reset());
  });
  expand.addEventListener("click", () => fullscreen(!expanded));
  document.addEventListener("keydown", e => {
    if (expanded && e.key === "Escape") fullscreen(false);
  });
  toggle.addEventListener("click", () => {
    theme = theme === "light" ? "dark" : "light";
    labels();
    stages.forEach(s => s.send(theme));
  });
  controls.forEach(btn => btn.addEventListener("click", () => {
    pair.dataset.device = btn.dataset.surface;
    controls.forEach(other => other.setAttribute("aria-pressed", String(other === btn)));
  }));
  labels();
  onLang(labels);
}
