/**
 * Regression tests for M-11 / B-MTCL-11: mobile direct terminal typing queue preservation.
 *
 * 1. Runtime unit tests exercising `resolveDirectTypingFlushError` across transient errors
 *    (timeout, offline/disconnect, HTTP 500/internal, unknown Error, partial send ordering
 *    with newly typed `pendingQueue`), uncertain in-flight timeouts, and terminal refusals
 *    (`not_found`, `unsupported`, `forbidden`).
 * 2. TypeScript AST verification ensuring `apps/mobile/src/components/detail.tsx`'s
 *    `useDirectTyping.flush` `catch (e)` block actually delegates to
 *    `resolveDirectTypingFlushError`, assigns `o.queue = <resolved>.nextQueue` as the sole
 *    queue mutation, schedules retry on `<resolved>.shouldRetry`, and NEVER wipes
 *    `o.queue = ""` unconditionally.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  DIRECT_TYPING_FALLBACK_ERROR,
  DIRECT_TYPING_RETRY_MS,
  TERMINAL_DIRECT_TYPING_CODES,
  isTerminalDirectTypingError,
  resolveDirectTypingFlushError,
} from "../src/lib/directTyping.ts";

interface TsNode {
  kind: number;
  pos: number;
  end: number;
  getText(sourceFile?: TsSourceFile): string;
}

interface TsSourceFile extends TsNode {
  statements: readonly TsNode[];
}

interface TsIdentifier extends TsNode {
  text: string;
}

interface TsStringLiteral extends TsNode {
  text: string;
}

interface TsImportSpecifier extends TsNode {
  name: TsIdentifier;
  propertyName?: TsIdentifier;
}

interface TsNamedImports extends TsNode {
  elements: readonly TsImportSpecifier[];
}

interface TsImportDeclaration extends TsNode {
  importClause?: { namedBindings?: TsNode };
  moduleSpecifier: TsNode;
}

interface TsBlock extends TsNode {
  statements: readonly TsNode[];
}

interface TsFunctionDeclaration extends TsNode {
  name?: TsIdentifier;
  body?: TsBlock;
}

interface TsTryStatement extends TsNode {
  tryBlock: TsBlock;
  catchClause?: { block: TsBlock };
}

interface TsVariableDeclaration extends TsNode {
  name: TsNode;
  initializer?: TsNode;
}

interface TsCallExpression extends TsNode {
  expression: TsNode;
  arguments: readonly TsNode[];
}

interface TsPropertyAssignment extends TsNode {
  name: TsNode;
  initializer: TsNode;
}

interface TsShorthandPropertyAssignment extends TsNode {
  name: TsIdentifier;
}

interface TsObjectLiteralExpression extends TsNode {
  properties: readonly TsNode[];
}

interface TsPropertyAccessExpression extends TsNode {
  expression: TsNode;
  name: TsIdentifier;
}

interface TsBinaryExpression extends TsNode {
  left: TsNode;
  operatorToken: { kind: number };
  right: TsNode;
}

interface TsIfStatement extends TsNode {
  expression: TsNode;
  thenStatement: TsNode;
  elseStatement?: TsNode;
}

interface TsCompilerApi {
  ScriptTarget: { ESNext: number };
  ScriptKind: { TSX: number };
  SyntaxKind: {
    EqualsToken: number;
    PlusEqualsToken: number;
    BarBarEqualsToken: number;
    AmpersandAmpersandEqualsToken: number;
    QuestionQuestionEqualsToken: number;
  };
  createSourceFile(
    fileName: string,
    sourceText: string,
    languageVersion: number,
    setParentNodes?: boolean,
    scriptKind?: number,
  ): TsSourceFile;
  forEachChild<T>(node: TsNode, cbNode: (node: TsNode) => T | undefined): T | undefined;
  isImportDeclaration(node: TsNode): node is TsImportDeclaration;
  isNamedImports(node: TsNode): node is TsNamedImports;
  isStringLiteral(node: TsNode): node is TsStringLiteral;
  isNoSubstitutionTemplateLiteral(node: TsNode): node is TsStringLiteral;
  isFunctionDeclaration(node: TsNode): node is TsFunctionDeclaration;
  isTryStatement(node: TsNode): node is TsTryStatement;
  isVariableDeclaration(node: TsNode): node is TsVariableDeclaration;
  isIdentifier(node: TsNode): node is TsIdentifier;
  isCallExpression(node: TsNode): node is TsCallExpression;
  isObjectLiteralExpression(node: TsNode): node is TsObjectLiteralExpression;
  isPropertyAssignment(node: TsNode): node is TsPropertyAssignment;
  isShorthandPropertyAssignment(node: TsNode): node is TsShorthandPropertyAssignment;
  isPropertyAccessExpression(node: TsNode): node is TsPropertyAccessExpression;
  isBinaryExpression(node: TsNode): node is TsBinaryExpression;
  isIfStatement(node: TsNode): node is TsIfStatement;
}

async function loadDetailSourceAndTs(): Promise<{ source: string; ts: TsCompilerApi }> {
  const fsSpec = "node:fs";
  const modSpec = "node:module";
  const pathSpec = "node:path";
  const urlSpec = "node:url";

  const { existsSync, readFileSync, statSync } = (await import(fsSpec)) as {
    existsSync: (p: string) => boolean;
    readFileSync: (p: string, enc: string) => string;
    statSync: (p: string) => { isFile: () => boolean };
  };
  const { createRequire } = (await import(modSpec)) as {
    createRequire: (p: string) => (id: string) => unknown;
  };
  const pathMod = (await import(pathSpec)) as {
    join: (...parts: string[]) => string;
    resolve: (...parts: string[]) => string;
  };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

  const detailPath = fileURLToPath(new URL("../src/components/detail.tsx", import.meta.url));
  const source = readFileSync(detailPath, "utf8");
  const repoRoot = pathMod.resolve(fileURLToPath(new URL("../../..", import.meta.url)));

  const roots = [repoRoot];
  try {
    const dotGit = pathMod.resolve(repoRoot, ".git");
    if (existsSync(dotGit) && statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (m?.[1]) {
        const gitDir = pathMod.resolve(repoRoot, m[1].trim());
        const commonDir = pathMod.join(gitDir, "commondir");
        const mainRoot = existsSync(commonDir)
          ? pathMod.resolve(gitDir, readFileSync(commonDir, "utf8").trim(), "..")
          : pathMod.resolve(gitDir, "..", "..", "..");
        if (mainRoot !== repoRoot) roots.push(mainRoot);
      }
    }
  } catch {
    // ignore worktree probe failure
  }

  let ts: TsCompilerApi | null = null;
  for (const root of roots) {
    for (const rel of ["apps/mobile/package.json", "apps/desktop/package.json", "package.json"]) {
      const pkgPath = pathMod.resolve(root, rel);
      if (!existsSync(pkgPath)) continue;
      try {
        ts = createRequire(pkgPath)("typescript") as TsCompilerApi;
        break;
      } catch {
        // try next manifest
      }
    }
    if (ts) break;
  }

  assert.ok(ts, "expected TypeScript compiler to be resolvable for AST verification");
  return { source, ts };
}

function walkAst(ts: TsCompilerApi, root: TsNode, visit: (node: TsNode) => void): void {
  visit(root);
  ts.forEachChild(root, (child) => {
    walkAst(ts, child, visit);
    return undefined;
  });
}

// ---------------------------------------------------------------------------
// 1. Runtime unit tests for resolveDirectTypingFlushError
// ---------------------------------------------------------------------------

test("resolveDirectTypingFlushError preserves unsent chunks ahead of pendingQueue on transient errors", () => {
  assert.equal(DIRECT_TYPING_RETRY_MS, 1200);

  // Disconnect / offline
  assert.deepEqual(
    resolveDirectTypingFlushError({
      pieces: ["git status\r"],
      sentCount: 0,
      pendingQueue: "",
      error: { code: "offline", message: "还没连上服务器" },
    }),
    {
      nextQueue: "git status\r",
      shouldClear: false,
      shouldRetry: true,
      unsupported: false,
      blurInput: false,
      message: "还没连上服务器",
    },
  );

  // Non-uncertain timeout preserves unsent + newly typed text in order
  assert.deepEqual(
    resolveDirectTypingFlushError({
      pieces: ["echo ", "hello"],
      sentCount: 0,
      pendingQueue: " world\r",
      error: { code: "timeout", message: "request timed out", uncertain: false },
    }),
    {
      nextQueue: "echo hello world\r",
      shouldClear: false,
      shouldRetry: true,
      unsupported: false,
      blurInput: false,
      message: "request timed out",
    },
  );

  // Server 500 / internal error
  assert.deepEqual(
    resolveDirectTypingFlushError({
      pieces: ["pnpm test\r"],
      sentCount: 0,
      pendingQueue: "",
      error: { code: "internal", message: "HTTP 500" },
    }),
    {
      nextQueue: "pnpm test\r",
      shouldClear: false,
      shouldRetry: true,
      unsupported: false,
      blurInput: false,
      message: "HTTP 500",
    },
  );

  // Unknown plain Error (no code) and null error fallback message
  assert.deepEqual(
    resolveDirectTypingFlushError({
      pieces: ["ls"],
      sentCount: 0,
      pendingQueue: " -la",
      error: new Error("socket hang up"),
    }),
    {
      nextQueue: "ls -la",
      shouldClear: false,
      shouldRetry: true,
      unsupported: false,
      blurInput: false,
      message: "socket hang up",
    },
  );

  assert.deepEqual(
    resolveDirectTypingFlushError({
      pieces: ["pwd\r"],
      sentCount: 0,
      pendingQueue: "",
      error: null,
    }),
    {
      nextQueue: "pwd\r",
      shouldClear: false,
      shouldRetry: true,
      unsupported: false,
      blurInput: false,
      message: DIRECT_TYPING_FALLBACK_ERROR,
    },
  );
});

test("resolveDirectTypingFlushError handles partial send (sentCount > 0) and strict FIFO pendingQueue ordering", () => {
  // Chunk 0 succeeded, chunk 1 failed transiently while user kept typing chunk 3 into o.queue.
  const partial = resolveDirectTypingFlushError({
    pieces: ["chunk-0|", "chunk-1|", "chunk-2|"],
    sentCount: 1,
    pendingQueue: "typed-while-awaiting",
    error: { code: "offline", message: "连接已关闭" },
  });
  assert.deepEqual(partial, {
    nextQueue: "chunk-1|chunk-2|typed-while-awaiting",
    shouldClear: false,
    shouldRetry: true,
    unsupported: false,
    blurInput: false,
    message: "连接已关闭",
  });

  // All chunks already sent & nothing newly queued -> no redundant retry timer.
  const nothingLeft = resolveDirectTypingFlushError({
    pieces: ["a", "b"],
    sentCount: 2,
    pendingQueue: "",
    error: { code: "offline", message: "连接已关闭" },
  });
  assert.deepEqual(nothingLeft, {
    nextQueue: "",
    shouldClear: false,
    shouldRetry: false,
    unsupported: false,
    blurInput: false,
    message: "连接已关闭",
  });

  // All chunks already sent, but user typed more text -> keep pendingQueue and retry.
  const onlyPending = resolveDirectTypingFlushError({
    pieces: ["a"],
    sentCount: 1,
    pendingQueue: "next",
    error: { code: "offline", message: "连接已关闭" },
  });
  assert.deepEqual(onlyPending, {
    nextQueue: "next",
    shouldClear: false,
    shouldRetry: true,
    unsupported: false,
    blurInput: false,
    message: "连接已关闭",
  });

  // Defensive clamping for negative / NaN sentCount preserves all pieces.
  assert.equal(
    resolveDirectTypingFlushError({
      pieces: ["x", "y"],
      sentCount: -3,
      pendingQueue: "z",
      error: { code: "offline", message: "off" },
    }).nextQueue,
    "xyz",
  );
  assert.equal(
    resolveDirectTypingFlushError({
      pieces: ["x", "y"],
      sentCount: Number.NaN,
      pendingQueue: "z",
      error: { code: "offline", message: "off" },
    }).nextQueue,
    "xyz",
  );
});

test("resolveDirectTypingFlushError preserves newly typed pendingQueue without duplicating uncertain in-flight piece", () => {
  const uncertain = resolveDirectTypingFlushError({
    pieces: ["in-flight-cmd\r"],
    sentCount: 0,
    pendingQueue: "typed-after",
    error: { code: "timeout", message: "电脑那边没有及时回应", uncertain: true },
  });
  assert.deepEqual(uncertain, {
    nextQueue: "typed-after",
    shouldClear: false,
    shouldRetry: false,
    unsupported: false,
    blurInput: false,
    message: "电脑那边没有及时回应",
  });
});

test("resolveDirectTypingFlushError clears queue without retry on terminal errors (not_found, unsupported, forbidden)", () => {
  assert.deepEqual([...TERMINAL_DIRECT_TYPING_CODES].sort(), ["forbidden", "not_found", "unsupported"]);
  assert.equal(isTerminalDirectTypingError("not_found"), true);
  assert.equal(isTerminalDirectTypingError("unsupported"), true);
  assert.equal(isTerminalDirectTypingError("forbidden"), true);
  assert.equal(isTerminalDirectTypingError("offline"), false);
  assert.equal(isTerminalDirectTypingError("timeout"), false);
  assert.equal(isTerminalDirectTypingError("internal"), false);
  assert.equal(isTerminalDirectTypingError(undefined), false);

  for (const code of ["not_found", "unsupported", "forbidden"] as const) {
    const res = resolveDirectTypingFlushError({
      pieces: ["echo hi", "\r"],
      sentCount: 0,
      pendingQueue: "extra-typed",
      error: { code, message: `failed: ${code}` },
    });
    assert.deepEqual(res, {
      nextQueue: "",
      shouldClear: true,
      shouldRetry: false,
      unsupported: code === "unsupported",
      blurInput: code === "unsupported",
      message: `failed: ${code}`,
    });
  }
});

// ---------------------------------------------------------------------------
// 2. AST structural guard on apps/mobile/src/components/detail.tsx (kills M-11)
// ---------------------------------------------------------------------------

test("M-11 guard: detail.tsx useDirectTyping.flush catch(e) delegates queue recovery to resolveDirectTypingFlushError and never wipes o.queue unconditionally", async () => {
  const { source, ts } = await loadDetailSourceAndTs();
  const sf = ts.createSourceFile("detail.tsx", source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TSX);

  // 1. Must import resolveDirectTypingFlushError from ../lib/directTyping.
  let importedHelper = false;
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (stmt.moduleSpecifier.text !== "../lib/directTyping") continue;
    const bindings = stmt.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const importedName = el.propertyName ? el.propertyName.text : el.name.text;
        if (importedName === "resolveDirectTypingFlushError") importedHelper = true;
      }
    }
  }
  assert.equal(
    importedHelper,
    true,
    "detail.tsx must import resolveDirectTypingFlushError from ../lib/directTyping",
  );

  // 2. Locate useDirectTyping -> flush -> try { ... } catch (e) { ... }.
  let useDirectTypingFn: TsFunctionDeclaration | null = null;
  walkAst(ts, sf, (node) => {
    if (!useDirectTypingFn && ts.isFunctionDeclaration(node) && node.name?.text === "useDirectTyping") {
      useDirectTypingFn = node;
    }
  });
  assert.ok(useDirectTypingFn, "expected function useDirectTyping in detail.tsx");

  let flushFn: TsFunctionDeclaration | null = null;
  walkAst(ts, useDirectTypingFn, (node) => {
    if (!flushFn && ts.isFunctionDeclaration(node) && node.name?.text === "flush") {
      flushFn = node;
    }
  });
  assert.ok(flushFn, "expected function flush inside useDirectTyping");

  let catchBlock: TsBlock | null = null;
  walkAst(ts, flushFn, (node) => {
    if (!catchBlock && ts.isTryStatement(node) && node.catchClause?.block) {
      catchBlock = node.catchClause.block;
    }
  });
  assert.ok(catchBlock, "expected try/catch block inside useDirectTyping.flush");

  // 3. Verify catch(e) calls resolveDirectTypingFlushError({ pieces, sentCount: sent, pendingQueue: o.queue, error: err|e })
  //    and captures the result in a variable.
  let resolvedVarName: string | null = null;
  let helperCallPos = -1;
  const helperProps = new Map<string, string>();

  walkAst(ts, catchBlock, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return;
    if (!ts.isCallExpression(node.initializer)) return;
    if (!ts.isIdentifier(node.initializer.expression)) return;
    if (node.initializer.expression.text !== "resolveDirectTypingFlushError") return;

    resolvedVarName = node.name.text;
    helperCallPos = node.pos;
    const firstArg = node.initializer.arguments[0];
    if (firstArg && ts.isObjectLiteralExpression(firstArg)) {
      for (const prop of firstArg.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) {
          helperProps.set(prop.name.text, prop.name.text);
        } else if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
          helperProps.set(prop.name.text, prop.initializer.getText(sf).trim());
        }
      }
    }
  });

  assert.ok(
    resolvedVarName,
    "useDirectTyping.flush catch(e) must assign const resolved = resolveDirectTypingFlushError(...)",
  );
  assert.equal(helperProps.get("pieces"), "pieces", "resolveDirectTypingFlushError must receive pieces");
  assert.equal(helperProps.get("sentCount"), "sent", "resolveDirectTypingFlushError must receive sentCount: sent");
  assert.equal(
    helperProps.get("pendingQueue"),
    "o.queue",
    "resolveDirectTypingFlushError must receive pendingQueue: o.queue",
  );
  assert.ok(
    helperProps.get("error") === "err" || helperProps.get("error") === "e",
    `resolveDirectTypingFlushError must receive the caught error (got ${String(helperProps.get("error"))})`,
  );

  // 4. Inspect EVERY assignment to o.queue / out.current.queue inside catch(e).
  //    There must be NO empty-string wipe (`o.queue = ""`) anywhere in catch(e), and
  //    EXACTLY ONE assignment: `o.queue = <resolvedVar>.nextQueue` AFTER the helper call.
  const assignmentKinds = new Set<number>([
    ts.SyntaxKind.EqualsToken,
    ts.SyntaxKind.PlusEqualsToken,
    ts.SyntaxKind.BarBarEqualsToken,
    ts.SyntaxKind.AmpersandAmpersandEqualsToken,
    ts.SyntaxKind.QuestionQuestionEqualsToken,
  ]);
  const queueAssignments: Array<{ left: string; right: string; pos: number; isEmptyStringLiteral: boolean }> = [];

  walkAst(ts, catchBlock, (node) => {
    if (!ts.isBinaryExpression(node) || !assignmentKinds.has(node.operatorToken.kind)) return;
    const leftText = node.left.getText(sf).replace(/\s+/g, "");
    if (leftText !== "o.queue" && leftText !== "out.current.queue") return;
    const isEmptyStringLiteral =
      (ts.isStringLiteral(node.right) || ts.isNoSubstitutionTemplateLiteral(node.right)) &&
      node.right.text === "";
    queueAssignments.push({
      left: leftText,
      right: node.right.getText(sf).replace(/\s+/g, ""),
      pos: node.pos,
      isEmptyStringLiteral,
    });
  });

  const emptyWipes = queueAssignments.filter((a) => a.isEmptyStringLiteral);
  assert.equal(
    emptyWipes.length,
    0,
    `M-11 regression: catch(e) directly wipes ${emptyWipes.map((w) => `${w.left} = ""`).join(", ")} instead of delegating to resolveDirectTypingFlushError`,
  );
  assert.equal(
    queueAssignments.length,
    1,
    `expected exactly 1 o.queue assignment in catch(e) (from ${resolvedVarName}.nextQueue), found ${queueAssignments.length}: ${JSON.stringify(queueAssignments)}`,
  );
  assert.equal(
    queueAssignments[0]?.right,
    `${resolvedVarName}.nextQueue`,
    `catch(e) must assign o.queue = ${resolvedVarName}.nextQueue`,
  );
  assert.ok(
    (queueAssignments[0]?.pos ?? -1) > helperCallPos,
    "o.queue must only be updated after resolveDirectTypingFlushError has read pendingQueue: o.queue",
  );

  // 5. Verify retry timer is gated by <resolvedVar>.shouldRetry and schedules flush().
  let hasRetrySchedule = false;
  walkAst(ts, catchBlock, (node) => {
    if (!ts.isIfStatement(node)) return;
    const condText = node.expression.getText(sf);
    const bodyText = node.thenStatement.getText(sf);
    if (
      condText.includes(`${resolvedVarName}.shouldRetry`) &&
      bodyText.includes("setTimeout") &&
      bodyText.includes("flush()")
    ) {
      hasRetrySchedule = true;
    }
  });
  assert.equal(
    hasRetrySchedule,
    true,
    `catch(e) must schedule retry flush() via setTimeout when ${resolvedVarName}.shouldRetry is true`,
  );
});
