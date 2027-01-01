import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { ConfigError, Sealer } from "../src/assistant/configstore.ts";
import { ConfigError as ContractError } from "../src/assistant/configContract.ts";
import { Sealer as SharedSealer } from "../src/sealer.ts";
import { createLlmSubagentRunner } from "../src/assistant/fiveLayerTools.ts";
import { createLlmSubagentRunner as runSubagent } from "../src/assistant/llmSubagentRunner.ts";
import { escapeTagPayload } from "../src/assistant/promptCompiler.ts";
import { escapeTagPayload as escapePayload } from "../src/assistant/promptBoundary.ts";
import { assertPublicHttpUrl } from "../src/assistant/plugins.ts";
import { assertPublicHttpUrl as validateUrl } from "../src/assistant/publicWeb.ts";
import { TeaHttpError } from "../src/teaStore.ts";
import { TeaHttpError as SharedTeaError } from "../src/teaHttpError.ts";

test("relay facades preserve a single runtime identity for shared contracts and services", () => {
  assert.equal(Sealer, SharedSealer);
  assert.equal(ConfigError, ContractError);
  assert.equal(TeaHttpError, SharedTeaError);
  assert.equal(createLlmSubagentRunner, runSubagent);
  assert.equal(escapeTagPayload, escapePayload);
  assert.equal(assertPublicHttpUrl, validateUrl);
  const sealer = new Sealer(null);
  const value = "shared configuration";
  assert.equal(sealer.open(sealer.seal(value)), value);
});

// Type-only references are edges too: importing a dispatcher type from its
// consumer reintroduces the same architectural cycle without a runtime import.
function localImports(file: string): Set<string> {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  const imports = new Set<string>();
  function visit(node: ts.Node): void {
    let specifier: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier) && specifier.text.startsWith(".")) {
      imports.add(resolve(dirname(file), specifier.text));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return imports;
}

test("relay module graph stays acyclic, including type imports, dynamic imports and re-exports", () => {
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const files = new Set(readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter(file => file.endsWith(".ts"))
    .map(file => resolve(root, file)));
  const complete = new Set<string>();
  const stack: string[] = [];
  function check(file: string): void {
    if (complete.has(file)) return;
    const entry = stack.indexOf(file);
    if (entry >= 0) {
      const cycle = [...stack.slice(entry), file].map(path => relative(root, path));
      assert.fail("relay dependency cycle: " + cycle.join(" -> "));
    }
    stack.push(file);
    for (const dependency of localImports(file)) {
      if (files.has(dependency)) check(dependency);
    }
    stack.pop();
    complete.add(file);
  }
  assert.ok(files.size);
  for (const file of files) check(file);
});
