import type React from "react";

export interface NodeFsLike {
  existsSync(p: string | URL): boolean;
  mkdirSync(p: string, opts?: { recursive?: boolean }): void;
  mkdtempSync(prefix: string): string;
  readFileSync(p: string | URL, enc: "utf8"): string;
  rmSync(
    p: string,
    opts?: { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number },
  ): void;
  statSync(p: string | URL): { isFile(): boolean; isDirectory(): boolean; size: number };
  writeFileSync(p: string, data: Uint8Array | string): void;
}

export interface NodePathLike {
  dirname(p: string): string;
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
}

export interface NodeOsLike {
  tmpdir(): string;
}

export interface NodeUrlLike {
  fileURLToPath(u: string | URL): string;
  pathToFileURL(p: string): URL;
}

export interface NodeStreamPipeLike {
  resume?: () => void;
  removeAllListeners?: () => void;
  destroy?: () => void;
  on?: (ev: "data", cb: (chunk: Uint8Array) => void) => void;
}

export interface NodeChildProcLike {
  pid?: number;
  exitCode: number | null;
  signalCode: string | null;
  stdout: NodeStreamPipeLike | null;
  stderr: NodeStreamPipeLike | null;
  once: (ev: "exit", cb: (code: number | null) => void) => void;
  kill: (signal?: string) => boolean;
  unref?: () => void;
}

export interface NodeChildProcessLike {
  spawn(cmd: string, args: string[], opts: { stdio: [string, string, string] }): NodeChildProcLike;
  spawnSync(cmd: string, args: string[], opts?: { stdio?: string }): { status: number | null };
}

export interface NodeHttpReqLike {
  url?: string;
}

export interface NodeHttpResLike {
  writeHead(status: number, headers?: Record<string, string>): NodeHttpResLike;
  end(body?: string): void;
}

export interface NodeHttpServerLike {
  listen(port: number, host: string, cb: () => void): void;
  address(): { port: number } | string | null;
  closeAllConnections?: () => void;
  close(): void;
}

export interface NodeHttpLike {
  createServer(handler: (req: NodeHttpReqLike, res: NodeHttpResLike) => void): NodeHttpServerLike;
}

export interface RenderedNode {
  tag: string;
  props: Record<string, unknown>;
  children: Array<RenderedNode | string>;
}

export interface InteractiveReactHost {
  reset(): void;
  beginRender(): void;
  useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void];
  useRef<T>(init: T): { current: T };
  useEffect(fn: () => void | (() => void), deps?: readonly unknown[]): void;
  flushEffects(): void;
  setDark(dark: boolean): void;
  isDark(): boolean;
  expandElement(node: unknown, pathPrefix?: string): Array<RenderedNode | string>;
  render<P extends Record<string, unknown>>(
    Component: (props: P) => unknown,
    props?: P,
  ): RenderedNode[];
}

export interface InstallMobileTsxHooksOptions {
  namespace?: string;
  stubs?: Record<string, string>;
  resolveOverride?: (
    specifier: string,
    context: { parentURL?: string },
  ) => { url: string; shortCircuit?: boolean } | null | undefined;
  transpileTs?: boolean;
  stripBinaryRequires?: boolean;
}

export declare const nodeFs: NodeFsLike;
export declare const nodePath: NodePathLike;
export declare const nodeOs: NodeOsLike;
export declare const nodeUrl: NodeUrlLike;
export declare const nodeHttp: NodeHttpLike;
export declare const nodeChildProcess: NodeChildProcessLike;
export declare const MOBILE_ROOT: string;
export declare const PROTOCOL_ENTRY_URL: string;

export declare function stripTypeScriptTypes(
  code: string,
  opts?: { mode?: "strip" | "transform" },
): string;
export declare function renderToStaticMarkup(element: React.ReactElement): string;
export declare function transpileTsxSource(
  source: string,
  filePath: string,
  options?: { stripBinaryRequires?: boolean },
): string;
export declare function createVirtualZustandSource(): string;
export declare function createVirtualZustandMiddlewareSource(): string;
export declare function createVirtualReactHostSource(globalHostKey: string): string;
export declare function createVirtualJsxRuntimeSource(): string;
export declare function createInteractiveReactHost(): InteractiveReactHost;
export declare function collectText(nodes: readonly (RenderedNode | string)[]): string;
export declare function findNodes(
  nodes: readonly (RenderedNode | string)[],
  pred: (n: RenderedNode) => boolean,
): RenderedNode[];
export declare function flattenStyle(style: unknown): Record<string, unknown>;
export declare function installMobileTsxHooks(options?: InstallMobileTsxHooksOptions): void;
export declare function readMobileModuleAsJs(relPath: string): string;
