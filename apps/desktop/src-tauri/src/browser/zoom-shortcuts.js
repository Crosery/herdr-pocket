// Installed at document start in the isolated client world, including embedded players.
// Only a trusted key in this panel may step zoom. Never intercept wheel or swipe events.
window.addEventListener("keydown", function (ev) {
  if (!ev.isTrusted || ev.isComposing || ev.defaultPrevented ||
      !ev.metaKey || ev.ctrlKey || ev.altKey) return;
  const step = ev.key === "+" || ev.key === "=" ? "in" :
    ev.shiftKey ? null : ev.key === "-" ? "out" : ev.key === "0" ? "reset" : null;
  const bridge = window.webkit?.messageHandlers?.hpGuest;
  if (!step || !bridge) return;
  bridge.postMessage(JSON.stringify({ token: TOKEN, kind: "zoom-step", step }));
  ev.preventDefault();
  ev.stopPropagation();
}, true);
