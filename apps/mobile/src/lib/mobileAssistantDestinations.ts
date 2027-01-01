/** Map saved shortcuts and notification destinations to the same stack pages as More. */
export const assistantDestinations = {
  today: { title: "今日", href: "/today", icon: "calendar-today" },
  teahouse: { title: "伙伴", href: "/partners", icon: "account-multiple-outline" },
} as const;

export type AssistantDestination = keyof typeof assistantDestinations;

export function assistantDestination(segment: unknown, partnersEnabled: boolean) {
  switch (segment) {
    case "routines":
    case "calendar":
      return "/calendar";
    case "today":
      return assistantDestinations.today.href;
    case "teahouse":
      return partnersEnabled ? assistantDestinations.teahouse.href : null;
    default:
      return null;
  }
}
