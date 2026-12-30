import type { Agent } from "@herdr-pocket/protocol";
import { isWide } from "./ansi.ts";

export interface DemoChoiceOption {
  index: number;
  label: string;
  decision: "approve" | "reject";
  replyText: string;
  resolvedTitle: string;
}

export interface DemoChoiceMenu {
  prompt: string;
  options: readonly DemoChoiceOption[];
  cursorIndex: number;
  resolution: "open" | "approved" | "rejected" | "cancelled";
}

export type MockTerminalKeyEffect =
  | { kind: "cursor_moved"; cursorIndex: number }
  | { kind: "interrupt"; replyText: string }
  | { kind: "cancel"; replyText: string }
  | {
      kind: "resolve_choice";
      decision: "approve" | "reject";
      userLabel: string;
      replyText: string;
      resolvedTitle: string;
    }
  | { kind: "noop" };

const E = "\x1b[";

function boxRow(edge: string, inner: string, cells: number): string {
  const plain = inner.replace(/\x1b\[[0-9;]*m/g, "");
  let w = 0;
  for (const ch of plain) w += isWide(ch.codePointAt(0)!) ? 2 : 1;
  return `${edge}│${E}0m${inner}${" ".repeat(Math.max(0, cells - w))}${edge}│${E}0m`;
}

export function createInitialDemoChoiceMenus(agents: readonly Agent[]): Map<string, DemoChoiceMenu> {
  const map = new Map<string, DemoChoiceMenu>();
  for (const a of agents) {
    if (a.status !== "blocked" || a.errored) continue;
    const title = a.title ?? "";
    if (title.includes("迁移脚本")) {
      map.set(a.key, {
        prompt: "要不要删掉？",
        cursorIndex: 0,
        resolution: "open",
        options: [
          {
            index: 0,
            label: "是，删除这 3 个文件",
            decision: "approve",
            replyText: "已删除这 3 个不再被引用的迁移脚本，并复核测试全部通过。",
            resolvedTitle: "已清理旧的迁移脚本",
          },
          {
            index: 1,
            label: "否，先保留",
            decision: "reject",
            replyText: "好的，已保留这 3 个旧的迁移脚本，没有执行任何删除操作。",
            resolvedTitle: "已保留旧的迁移脚本",
          },
        ],
      });
    } else if (title.includes("relay")) {
      map.set(a.key, {
        prompt: "是否重启 relay 服务？",
        cursorIndex: 0,
        resolution: "open",
        options: [
          {
            index: 0,
            label: "是，立即重启",
            decision: "approve",
            replyText: "已重启 relay 服务并确认连接恢复正常。",
            resolvedTitle: "已完成 relay 服务重启",
          },
          {
            index: 1,
            label: "否，暂不重启",
            decision: "reject",
            replyText: "好的，已取消重启，relay 服务保持当前运行状态。",
            resolvedTitle: "已取消重启 relay 服务",
          },
        ],
      });
    }
  }
  return map;
}

function normalizeKey(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Deterministic state transition for `terminal.keys` in demo mode:
 * - Cursor keys move the highlighted option while keeping `status === "blocked"` until confirmed.
 * - `ctrl+c` interrupts immediately and prevents any earlier timer from resurrecting.
 * - `esc` cancels cleanly to `idle` without flipping to approval.
 * - `enter` (or `y`/`n`) resolves the exact selected option (preserving refusal cleanly!).
 */
export function applyDemoTerminalKeys(
  menus: Map<string, DemoChoiceMenu>,
  agent: Agent | undefined,
  rawKeys: readonly string[],
): MockTerminalKeyEffect {
  if (!agent) return { kind: "noop" };
  const keys = rawKeys.map(normalizeKey).filter(Boolean);
  if (keys.length === 0) return { kind: "noop" };

  let lastCursorMoved: number | null = null;
  const menu = menus.get(agent.key);

  for (const key of keys) {
    if (key === "ctrl+c" || key === "c-c" || key === "\x03" || key === "^c") {
      if (menu && menu.resolution === "open") {
        menu.resolution = "cancelled";
      }
      return { kind: "interrupt", replyText: "已停止当前操作。" };
    }

    if (key === "esc" || key === "escape" || key === "\x1b") {
      if (menu && menu.resolution === "open") {
        menu.resolution = "cancelled";
        return { kind: "cancel", replyText: "已取消本次确认，保持原状未作修改。" };
      }
      if (agent.status === "blocked" || agent.status === "working") {
        return { kind: "cancel", replyText: "已取消当前等待状态。" };
      }
      return { kind: "noop" };
    }

    if (!menu || menu.resolution !== "open") {
      continue;
    }

    if (key === "down" || key === "arrowdown" || key === "j" || key === "tab") {
      menu.cursorIndex = Math.min(menu.options.length - 1, menu.cursorIndex + 1);
      lastCursorMoved = menu.cursorIndex;
      continue;
    }
    if (key === "up" || key === "arrowup" || key === "k") {
      menu.cursorIndex = Math.max(0, menu.cursorIndex - 1);
      lastCursorMoved = menu.cursorIndex;
      continue;
    }
    if (/^\d+$/.test(key)) {
      const idx = Number(key) - 1;
      if (idx >= 0 && idx < menu.options.length) {
        menu.cursorIndex = idx;
        lastCursorMoved = idx;
      }
      continue;
    }
    if (key === "n" || key === "no") {
      const opt = menu.options.find((o) => o.decision === "reject") ?? menu.options[menu.options.length - 1]!;
      menu.cursorIndex = opt.index;
      menu.resolution = "rejected";
      return {
        kind: "resolve_choice",
        decision: opt.decision,
        userLabel: opt.label,
        replyText: opt.replyText,
        resolvedTitle: opt.resolvedTitle,
      };
    }
    if (key === "y" || key === "yes") {
      const opt = menu.options.find((o) => o.decision === "approve") ?? menu.options[0]!;
      menu.cursorIndex = opt.index;
      menu.resolution = "approved";
      return {
        kind: "resolve_choice",
        decision: opt.decision,
        userLabel: opt.label,
        replyText: opt.replyText,
        resolvedTitle: opt.resolvedTitle,
      };
    }
    if (key === "enter" || key === "return" || key === "\r" || key === "\n" || key === "space") {
      const opt = menu.options[menu.cursorIndex] ?? menu.options[0]!;
      menu.resolution = opt.decision === "reject" ? "rejected" : "approved";
      return {
        kind: "resolve_choice",
        decision: opt.decision,
        userLabel: opt.label,
        replyText: opt.replyText,
        resolvedTitle: opt.resolvedTitle,
      };
    }
  }

  if (lastCursorMoved !== null) {
    return { kind: "cursor_moved", cursorIndex: lastCursorMoved };
  }
  return { kind: "noop" };
}

/** Renders the demo terminal screen reflecting the live choice cursor or resolved outcome. */
export function renderDemoTerminalScreen(
  menu: DemoChoiceMenu | undefined,
  typedLine: string,
): { text: string; ansi: string } {
  const plainLines = [
    "╭──────────────────────────────────────────╮",
    "│ ✻ Claude Code                            │",
    "│   cwd: ~/code/chord-book                 │",
    "╰──────────────────────────────────────────╯",
    "",
    "> 把和弦图组件改成可以左右滑动切换的",
    "",
    "● Bash(pnpm test ChordDiagram)",
    "  ⎿  PASS src/components/ChordDiagram.test.tsx",
    "     ✓ renders chord name (12 ms)",
    "     ✓ swipes to next chord (28 ms)",
    "",
    "● 和弦图现在可以左右滑动切换了。",
    "",
    "  迁移脚本里有 3 个不再被引用的文件：",
    "    migrations/2025-03-legacy-tabs.sql",
    "    migrations/2025-04-tmp-fix.sql",
    "    migrations/2025-05-rollback.sql",
    "",
  ];

  const ansiLines = [
    `${E}38;5;209m╭──────────────────────────────────────────╮${E}0m`,
    boxRow(`${E}38;5;209m`, ` ${E}38;5;209m✻${E}0m ${E}1mClaude Code${E}0m`, 42),
    boxRow(`${E}38;5;209m`, `   ${E}2mcwd: ~/code/chord-book${E}0m`, 42),
    `${E}38;5;209m╰──────────────────────────────────────────╯${E}0m`,
    "",
    `${E}2m>${E}0m 把和弦图组件改成可以左右滑动切换的`,
    "",
    `${E}32m●${E}0m ${E}1mBash${E}0m(pnpm test ChordDiagram)`,
    `  ${E}2m⎿${E}0m  ${E}42;30m PASS ${E}0m ChordDiagram.test.tsx`,
    `     ${E}32m✓${E}0m renders chord name ${E}2m(12 ms)${E}0m`,
    `     ${E}32m✓${E}0m swipes to next chord ${E}2m(28 ms)${E}0m`,
    "",
    `${E}37m●${E}0m 和弦图现在可以${E}1m左右滑动${E}0m切换了。`,
    "",
    "  迁移脚本里有 3 个不再被引用的文件：",
    `    ${E}36mmigrations/2025-03-legacy-tabs.sql${E}0m`,
    `    ${E}36mmigrations/2025-04-tmp-fix.sql${E}0m`,
    `    ${E}36mmigrations/2025-05-rollback.sql${E}0m`,
    "",
  ];

  if (!menu || menu.resolution === "open") {
    const activeMenu = menu ?? {
      prompt: "要不要删掉？",
      cursorIndex: 0,
      resolution: "open" as const,
      options: [
        { index: 0, label: "是，删除这 3 个文件", decision: "approve" as const, replyText: "", resolvedTitle: "" },
        { index: 1, label: "否，先保留", decision: "reject" as const, replyText: "", resolvedTitle: "" },
      ],
    };
    plainLines.push(`  ${activeMenu.prompt}`, "", " ╭────────────────────────────────────────╮");
    ansiLines.push(`  ${activeMenu.prompt}`, "", ` ${E}38;2;255;143;179m╭────────────────────────────────────────╮${E}0m`);
    for (const opt of activeMenu.options) {
      const selected = opt.index === activeMenu.cursorIndex;
      const plainRow = selected ? ` ❯ ${opt.index + 1}. ${opt.label}` : `   ${opt.index + 1}. ${opt.label}`;
      plainLines.push(` │${plainRow.padEnd(40, " ")}│`);
      const ansiInner = selected
        ? ` ${E}7m> ${opt.index + 1}. ${opt.label}${E}27m`
        : `   ${opt.index + 1}. ${opt.label}`;
      ansiLines.push(" " + boxRow(`${E}38;2;255;143;179m`, ansiInner, 40));
    }
    plainLines.push(" ╰────────────────────────────────────────╯", "");
    ansiLines.push(` ${E}38;2;255;143;179m╰────────────────────────────────────────╯${E}0m`, "", "");
  } else {
    const summary =
      menu.resolution === "rejected"
        ? "● 好的，已保留这 3 个旧的迁移脚本，未执行删除操作。"
        : menu.resolution === "approved"
          ? "● 已删除这 3 个不再被引用的迁移脚本，测试复核通过。"
          : "● 已取消本次确认，保持原状未作修改。";
    plainLines.push(summary, "");
    ansiLines.push(`${E}37m${summary}${E}0m`, "");
  }

  const baseText = plainLines.join("\n");
  const baseAnsi = ansiLines.join("\n");
  if (!typedLine) return { text: baseText, ansi: baseAnsi };
  return {
    text: `${baseText}> ${typedLine}\n`,
    ansi: `${baseAnsi}${E}38;2;255;143;179m>${E}0m ${typedLine}${E}7m ${E}0m`,
  };
}
