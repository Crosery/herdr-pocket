import { Suspense, lazy, memo } from "react";
import { ArrowLeft, Calendar, LayoutGrid, Sparkles } from "lucide-react";
import { PocketErrorBoundary } from "./PocketUI";
import { taskBoardStore } from "../lib/taskBoardStore";
import { returnFromTasksPage, setWorkbenchMode } from "../shell/shellStore";
import {
  resolveTasksReturnLabel,
  selectIncompleteTasksCount,
  tasksPageStore,
} from "../shell/standaloneTasksNav";
import { shortcutText } from "../shell/shortcuts";
import "../styles/standalone-tasks.css";

const TaskBoardView = lazy(() =>
  import("../views/TaskBoardView").then((m) => ({ default: m.TaskBoardView })),
);

/**
 * Standalone top-level Tasks stage (peer to Workbench and Assistant).
 * Keeps all interactive controls left-aligned so top-right floating surfaces never occlude them,
 * and offers 1-click reversible return to the exact prior Workbench or Assistant surface.
 */
export const StandaloneTasksStage = memo(function StandaloneTasksStage() {
  const returnMode = tasksPageStore.use((s) => s.returnMode);
  const openTasksCount = taskBoardStore.use(selectIncompleteTasksCount);
  const returnLabel = resolveTasksReturnLabel(returnMode);
  const openTasksKey = shortcutText("openTasks");
  const altTarget = returnMode === "assistant" ? "work" : "assistant";
  const altLabel = altTarget === "assistant" ? "前往助理" : "前往工作台";

  return (
    <div className="v3-tasks-stage" data-testid="standalone-tasks-stage">
      <div className="v3-tasks-stage-bar" data-tauri-drag-region="deep">
        <div className="v3-tasks-stage-left" data-tauri-drag-region="false">
          <button
            type="button"
            className="v3-tasks-return-btn"
            data-testid="tasks-stage-return-btn"
            title={openTasksKey ? `${returnLabel}（${openTasksKey}）` : returnLabel}
            onClick={() => returnFromTasksPage()}
          >
            <ArrowLeft size={13.5} aria-hidden="true" />
            <span>{returnLabel}</span>
          </button>

          <span className="v3-tasks-stage-sep" aria-hidden="true" />

          <div className="v3-tasks-stage-title">
            <Calendar size={14} aria-hidden="true" />
            <span>任务</span>
            {openTasksCount > 0 ? (
              <span
                className="v3-tasks-stage-pill mono num"
                data-testid="tasks-stage-open-count"
              >
                {openTasksCount} 项待办
              </span>
            ) : null}
          </div>

          <button
            type="button"
            className="v3-tasks-alt-btn"
            data-testid="tasks-stage-alt-nav-btn"
            title={altLabel}
            onClick={() => setWorkbenchMode(altTarget)}
          >
            {altTarget === "assistant" ? (
              <Sparkles size={12.5} aria-hidden="true" />
            ) : (
              <LayoutGrid size={12.5} aria-hidden="true" />
            )}
            <span>{altLabel}</span>
          </button>
        </div>

        <div className="v3-tasks-stage-spacer" data-tauri-drag-region="true" aria-hidden="true" />
      </div>

      <div className="v3-tasks-stage-body">
        <PocketErrorBoundary title="任务视图加载出错">
          <Suspense
            fallback={
              <div className="v3-tasks-stage-loading muted" role="status">
                正在加载任务看板…
              </div>
            }
          >
            <TaskBoardView />
          </Suspense>
        </PocketErrorBoundary>
      </div>
    </div>
  );
});
