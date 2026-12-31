/**
 * Modular CLI entrypoint for `hrp deliver`:
 * - `hrp deliver file <path> [--title <title>] [--session <key>] [--json|--ai]`
 * - `hrp deliver photo <path> [--caption <text>] [--alt <text>] [--session <key>] [--json|--ai]`
 * - `hrp deliver card --title <t> (--html-file <f> | --stdin) [--height <px>] [--allow-prompt | --no-prompt] [--summary <text>] [--session <key>] [--json|--ai]`
 * - `hrp deliver list [--session <key>] [--json|--ai]`
 *
 * Emits ONLY lightweight structured deliverable metadata to stdout and the session stream
 * (never dumps raw file contents or base64 blobs into agent context).
 */

import { parseArgs } from "node:util";
import {
  CHAT_DELIVERABLE_LIMITS,
  clampWidgetHeightPx,
  formatDeliverableSummary,
  type ChatDeliverableItem,
} from "@herdr-pocket/protocol";
import {
  EXIT_FAIL,
  EXIT_USAGE,
  buildJsonEnvelope,
  extractOutputFlags,
  printJsonEnvelope,
  resolveOutputContext,
  type OutputModeFlags,
} from "./cliStyle.ts";
import type { DeliverableControlRequest } from "./deliverablesRegistry.ts";

export interface DeliverCliControlResponse {
  readonly ok: boolean;
  readonly result?: {
    readonly sessionKey: string;
    readonly item?: ChatDeliverableItem;
    readonly items?: readonly ChatDeliverableItem[];
  };
  readonly error?: string;
  readonly code?: string;
}

export interface DeliverCliDeps {
  readonly sendControl: (req: DeliverableControlRequest) => Promise<DeliverCliControlResponse>;
  readonly readStdin?: () => Promise<string>;
  readonly cwd?: string;
  readonly writeOut?: (text: string) => void;
  readonly writeErr?: (text: string) => void;
  readonly exit?: (code: number) => never;
}

export interface DeliverCliRunResult {
  readonly exitCode: number;
  readonly payload: unknown;
  readonly text: string;
}

const DELIVER_USAGE = [
  "hrp deliver — 向当前对话交付文件卡、图片卡或沙箱交互微组件（轻量元数据，不向模型上下文塞入大文件）",
  "",
  "Usage:",
  "  hrp deliver file <path> [--title <title>] [--session <key>] [--json|--ai]",
  "  hrp deliver photo <path> [--caption <text>] [--alt <text>] [--session <key>] [--json|--ai]",
  "  hrp deliver card --title <title> (--html-file <file> | --stdin) [--height <px>] [--allow-prompt | --no-prompt] [--summary <text>] [--session <key>] [--json|--ai]",
  "  hrp deliver list [--session <key>] [--json|--ai]",
].join("\n");

async function readBoundedStdin(maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`stdin 内容超过上限（${maxBytes} 字节）`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function summarizeDeliveredItemForReceipt(item: ChatDeliverableItem): Record<string, unknown> {
  if (item.kind === "file") {
    return {
      id: item.id,
      kind: item.kind,
      sessionKey: item.sessionKey,
      token: item.token,
      fileName: item.fileName,
      path: item.path,
      mime: item.mime,
      sizeBytes: item.sizeBytes,
      ...(item.title ? { title: item.title } : {}),
    };
  }
  if (item.kind === "photo") {
    return {
      id: item.id,
      kind: item.kind,
      sessionKey: item.sessionKey,
      token: item.token,
      fileName: item.fileName,
      path: item.path,
      mime: item.mime,
      sizeBytes: item.sizeBytes,
      ...(item.width ? { width: item.width } : {}),
      ...(item.height ? { height: item.height } : {}),
      ...(item.caption ? { caption: item.caption } : {}),
    };
  }
  return {
    id: item.id,
    kind: item.kind,
    sessionKey: item.sessionKey,
    token: item.token,
    title: item.title,
    htmlBytes: Buffer.byteLength(item.html, "utf8"),
    allowPromptBridge: item.allowPromptBridge,
    ...(item.heightHintPx !== undefined ? { heightHintPx: item.heightHintPx } : {}),
    ...(item.sourcePath ? { sourcePath: item.sourcePath } : {}),
  };
}

function formatAiReceipt(command: string, receipt: Record<string, unknown>): string {
  const parts = [`status=ok`, `command=${JSON.stringify(command)}`];
  for (const [k, v] of Object.entries(receipt)) {
    if (v === undefined) continue;
    parts.push(`${k}=${typeof v === "string" ? JSON.stringify(v) : String(v)}`);
  }
  return parts.join(" ");
}

/** Pure, testable runner for `hrp deliver ...` returning exit code, structured payload, and formatted output. */
export async function runDeliverCli(
  argv: readonly string[],
  leadingFlags: OutputModeFlags,
  deps: DeliverCliDeps,
): Promise<DeliverCliRunResult> {
  const { flags, rest } = extractOutputFlags([...argv], leadingFlags);
  const ctx = resolveOutputContext(flags);
  const sub = rest[0]?.trim().toLowerCase();
  const subArgs = rest.slice(1);
  const cwd = deps.cwd ?? process.cwd();

  const makeFailure = (command: string, code: string, message: string, exitCode: number): DeliverCliRunResult => {
    const payload = { error: message, code };
    const text =
      ctx.mode === "json"
        ? JSON.stringify(buildJsonEnvelope(command, payload, { ok: false, error: { code, message } }))
        : ctx.mode === "ai"
          ? `status=error command=${JSON.stringify(command)} code=${code} message=${JSON.stringify(message)}`
          : `error: ${message}`;
    return { exitCode, payload, text };
  };

  if (!sub || sub === "help" || sub === "-h" || sub === "--help" || subArgs.includes("-h") || subArgs.includes("--help")) {
    const payload = { usage: DELIVER_USAGE };
    const text = ctx.mode === "json" ? JSON.stringify(buildJsonEnvelope("deliver help", payload)) : DELIVER_USAGE;
    return { exitCode: 0, payload, text };
  }

  let controlReq: DeliverableControlRequest;
  let commandLabel = `deliver ${sub}`;

  try {
    if (sub === "file") {
      const parsed = parseArgs({
        args: subArgs,
        allowPositionals: true,
        strict: true,
        options: {
          title: { type: "string" },
          session: { type: "string" },
        },
      });
      const targetPath = parsed.positionals[0]?.trim();
      if (!targetPath || parsed.positionals.length > 1) {
        return makeFailure(commandLabel, "usage", "Usage: hrp deliver file <path> [--title <title>] [--session <key>]", EXIT_USAGE);
      }
      controlReq = {
        action: "file",
        path: targetPath,
        cwd,
        ...(parsed.values.title ? { title: parsed.values.title } : {}),
        ...(parsed.values.session ? { sessionKey: parsed.values.session } : {}),
      };
    } else if (sub === "photo") {
      const parsed = parseArgs({
        args: subArgs,
        allowPositionals: true,
        strict: true,
        options: {
          caption: { type: "string" },
          alt: { type: "string" },
          session: { type: "string" },
        },
      });
      const targetPath = parsed.positionals[0]?.trim();
      if (!targetPath || parsed.positionals.length > 1) {
        return makeFailure(commandLabel, "usage", "Usage: hrp deliver photo <path> [--caption <text>] [--alt <text>] [--session <key>]", EXIT_USAGE);
      }
      controlReq = {
        action: "photo",
        path: targetPath,
        cwd,
        ...(parsed.values.caption ? { caption: parsed.values.caption } : {}),
        ...(parsed.values.alt ? { alt: parsed.values.alt } : {}),
        ...(parsed.values.session ? { sessionKey: parsed.values.session } : {}),
      };
    } else if (sub === "card") {
      const parsed = parseArgs({
        args: subArgs,
        allowPositionals: true,
        strict: true,
        options: {
          title: { type: "string" },
          "html-file": { type: "string" },
          stdin: { type: "boolean" },
          height: { type: "string" },
          "allow-prompt": { type: "boolean" },
          "no-prompt": { type: "boolean" },
          summary: { type: "string" },
          session: { type: "string" },
        },
      });
      if (parsed.positionals.length > 0) {
        return makeFailure(commandLabel, "usage", "hrp deliver card 不接受位置参数，请使用 --title 与 --html-file 或 --stdin", EXIT_USAGE);
      }
      const title = parsed.values.title?.trim();
      const htmlFile = parsed.values["html-file"]?.trim();
      const useStdin = parsed.values.stdin === true;
      if (!title) {
        return makeFailure(commandLabel, "usage", "hrp deliver card 必须提供 --title <title>", EXIT_USAGE);
      }
      if ((htmlFile ? 1 : 0) + (useStdin ? 1 : 0) !== 1) {
        return makeFailure(commandLabel, "usage", "hrp deliver card 必须且只能提供 --html-file <file> 或 --stdin 之一", EXIT_USAGE);
      }
      if (parsed.values["allow-prompt"] && parsed.values["no-prompt"]) {
        return makeFailure(commandLabel, "usage", "--allow-prompt 与 --no-prompt 不能同时指定", EXIT_USAGE);
      }
      let heightHintPx: number | undefined;
      if (parsed.values.height !== undefined) {
        const parsedHeight = Number(parsed.values.height);
        if (!Number.isFinite(parsedHeight) || parsedHeight <= 0) {
          return makeFailure(commandLabel, "usage", "--height 必须为正整数像素值", EXIT_USAGE);
        }
        heightHintPx = clampWidgetHeightPx(parsedHeight);
      }
      let html: string | undefined;
      if (useStdin) {
        const reader = deps.readStdin ?? (() => readBoundedStdin(CHAT_DELIVERABLE_LIMITS.maxCardHtmlBytes));
        html = await reader();
      }
      controlReq = {
        action: "card",
        title,
        cwd,
        ...(htmlFile ? { htmlFile } : { html }),
        ...(heightHintPx !== undefined ? { heightHintPx } : {}),
        allowPromptBridge: parsed.values["no-prompt"] ? false : true,
        ...(parsed.values.summary ? { summary: parsed.values.summary } : {}),
        ...(parsed.values.session ? { sessionKey: parsed.values.session } : {}),
      };
    } else if (sub === "list") {
      const parsed = parseArgs({
        args: subArgs,
        allowPositionals: true,
        strict: true,
        options: {
          session: { type: "string" },
        },
      });
      if (parsed.positionals.length > 0) {
        return makeFailure(commandLabel, "usage", "Usage: hrp deliver list [--session <key>]", EXIT_USAGE);
      }
      controlReq = {
        action: "list",
        cwd,
        ...(parsed.values.session ? { sessionKey: parsed.values.session } : {}),
      };
    } else {
      return makeFailure("deliver", "usage", `未知子命令 "${sub}"。支持：file | photo | card | list`, EXIT_USAGE);
    }
  } catch (err) {
    return makeFailure(commandLabel, "usage", err instanceof Error ? err.message : String(err), EXIT_USAGE);
  }

  let res: DeliverCliControlResponse;
  try {
    res = await deps.sendControl(controlReq);
  } catch (err) {
    return makeFailure(commandLabel, "daemon_unavailable", `本地 hostd 不可用：${(err as Error).message}`, EXIT_FAIL);
  }

  if (!res?.ok || !res.result) {
    const code = res?.code || "deliver_error";
    const msg = res?.error || "交付失败";
    const exitCode = code === "bad_request" || code === "usage" ? EXIT_USAGE : EXIT_FAIL;
    return makeFailure(commandLabel, code, msg, exitCode);
  }

  if (sub === "list") {
    const items = (res.result.items ?? []).map(summarizeDeliveredItemForReceipt);
    const payload = { sessionKey: res.result.sessionKey, count: items.length, items };
    const text =
      ctx.mode === "json"
        ? JSON.stringify(buildJsonEnvelope(commandLabel, payload))
        : ctx.mode === "ai"
          ? `status=ok command="deliver list" sessionKey=${JSON.stringify(res.result.sessionKey)} count=${items.length}`
          : items.length === 0
            ? "当前会话暂无已交付项。"
            : (res.result.items ?? []).map((it) => `- [${it.kind}] ${formatDeliverableSummary(it)} (${it.id})`).join("\n");
    return { exitCode: 0, payload, text };
  }

  const item = res.result.item;
  if (!item) {
    return makeFailure(commandLabel, "deliver_error", "hostd 未返回交付项元数据", EXIT_FAIL);
  }
  const receipt = summarizeDeliveredItemForReceipt(item);
  const text =
    ctx.mode === "json"
      ? JSON.stringify(buildJsonEnvelope(commandLabel, receipt))
      : ctx.mode === "ai"
        ? formatAiReceipt(commandLabel, receipt)
        : `${formatDeliverableSummary(item)} (id=${item.id})`;
  return { exitCode: 0, payload: receipt, text };
}

/** CLI wrapper invoked by `apps/hostd/src/cli.ts`. */
export async function deliverCommand(
  argv: string[],
  leadingFlags: OutputModeFlags,
  sendControl: (req: DeliverableControlRequest) => Promise<DeliverCliControlResponse>,
): Promise<void> {
  const { flags } = extractOutputFlags(argv, leadingFlags);
  const result = await runDeliverCli(argv, leadingFlags, { sendControl });
  if (result.exitCode === 0) {
    if (flags.json) {
      printJsonEnvelope("deliver", result.payload);
    } else if (result.text) {
      process.stdout.write(`${result.text}\n`);
    }
    return;
  }
  if (flags.json) {
    process.stdout.write(`${result.text}\n`);
  } else {
    process.stderr.write(`${result.text}\n`);
  }
  process.exit(result.exitCode);
}
