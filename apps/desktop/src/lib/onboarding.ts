export function matchedViewer<T extends { id: string; kind: string; invitationId?: string }>(
  devices: readonly T[],
  invitationId?: string,
  self?: string | null,
) {
  if (!invitationId) return undefined;
  return devices.find((d) => d.kind === "viewer" && d.id !== self && d.invitationId === invitationId);
}

/** Only offer an installer after a concrete relay has been configured. */
export function installerRelay(server?: string | null) {
  if (!server) return null;
  try {
    const url = new URL(server);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.hostname === "pocket.example.com" ||
      !/^\/[\w./%~-]*$/.test(url.pathname)
    )
      return null;
    return url.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function voiceReady(
  desktop: boolean,
  runtime?: { enabled: boolean; supported: boolean; registered: boolean } | null,
) {
  return desktop && !!runtime?.supported && runtime.enabled && runtime.registered;
}

export function demoQuestion(
  demo: boolean,
  agents: readonly {
    key: string;
    status: string;
    interaction?: { kind: string; choices?: readonly { key: string }[] };
  }[],
) {
  if (!demo) return;
  return agents.find(
    (a) => a.status === "blocked" && a.interaction?.kind === "question" && a.interaction.choices?.length,
  )?.key;
}

export function demoChoice(
  choices: readonly { key: string; label: string; selected: boolean }[],
  keys: readonly string[],
) {
  let index = Math.max(
    0,
    choices.findIndex((choice) => choice.selected),
  );
  let answer: string | undefined;
  for (const key of keys) {
    if (key === "enter") {
      answer = choices[index]?.label;
      break;
    }
    if (key === "up") index = Math.max(0, index - 1);
    if (key === "down") index = Math.min(choices.length - 1, index + 1);
  }
  return { choices: choices.map((choice, i) => ({ ...choice, selected: i === index })), answer };
}

export function demoEvents<T>() {
  const listeners = new Set<{ key: string; receive: (event: T) => void }>();
  return {
    listen(key: string, receive: (event: T) => void) {
      const entry = { key, receive };
      listeners.add(entry);
      return () => listeners.delete(entry);
    },
    publish(key: string, events: readonly T[]) {
      for (const listener of listeners) if (listener.key === key) events.forEach(listener.receive);
    },
  };
}
