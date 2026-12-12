export function noticeDestination(hydrated: boolean, link: string, found: boolean, hasSnapshot = true) {
  if (
    !hydrated ||
    (link === "online" && !hasSnapshot) ||
    link === "connecting" ||
    link === "offline" ||
    link === "idle"
  )
    return "waiting";
  return found && link === "online" ? "ready" : "missing";
}
