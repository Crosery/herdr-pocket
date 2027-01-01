declare module "node:test" {
  export interface TestContext {
    readonly mock: { readonly timers: {
      enable(options: { apis: ("setTimeout" | "setInterval" | "Date")[]; now?: number }): void;
      tick(milliseconds: number): void;
    } };
    skip(message?: string): void;
    after(fn: () => void | Promise<void>): void;
  }
  export default function test(name: string, fn: (t: TestContext) => void | Promise<void>): void;
  export function describe(name: string, fn: () => void | Promise<void>): void;
  export function it(name: string, fn: (t: TestContext) => void | Promise<void>): void;
}

declare module "node:assert/strict" {
  const assert: {
    ok(value: unknown, message?: string | Error): asserts value;
    equal<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    notEqual(actual: unknown, expected: unknown, message?: string | Error): void;
    deepEqual<T>(actual: unknown, expected: T, message?: string | Error): void;
    match(value: string, regExp: RegExp, message?: string | Error): void;
    doesNotMatch(value: string, regExp: RegExp, message?: string | Error): void;
    throws(fn: () => unknown, error?: RegExp | Function | Error, message?: string | Error): void;
    rejects(asyncFn: Promise<unknown> | (() => Promise<unknown>), error?: RegExp | Function | Error, message?: string | Error): Promise<void>;
  };
  export default assert;
}

declare module "node:fs" {
  export function readFileSync(path: string | URL, encoding: "utf8" | "utf-8"): string;
  export function existsSync(path: string | URL): boolean;
}
