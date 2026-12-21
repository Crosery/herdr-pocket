import type { WorkspaceTask } from "@herdr-pocket/protocol";

export function loadMobileCalendarHelpers(): Promise<typeof import("../src/lib/mobileCalendar.ts")>;

export function renderMobileCompletionReceiptCardHtml(
  task: Pick<WorkspaceTask, "status" | "trace">,
): Promise<string>;

export function renderMobileTaskDetailSheetHtml(props: {
  visible: boolean;
  task: WorkspaceTask;
  todayKey: string;
  onDismiss: () => void;
  onDeleted: () => void;
  onError: (msg: string) => void;
}): Promise<string>;
