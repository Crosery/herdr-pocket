# Layer 4 — Golden Master Suites (`tests/golden/`)

`tests/golden/` hosts deterministic **Canonical Semantic Snapshot** regression tests for complex input-to-output transformations where subtle formatting, parsing, or normalization drift causes user-visible regressions.

## Good Candidates for Golden Masters

- Terminal VT/ANSI screen parsing, row diffing (`rowsChange` / `applyRows`), and queue-preview extraction.
- Transcript event normalization, `<pasted_content>` unwrapping, and attachment path splitting (`splitFiles`).
- Release manifest (`RELEASE-MANIFEST.json`) and `SHA256SUMS` carry-forward serialization.
- Structured interaction / prompt detection across coding-agent harnesses.
- Sanitized "devil corpus" parser inputs (malformed UTF-8/surrogates, zero-width characters, mixed CRLF/LF, truncated escape sequences, nested Markdown/code fences).

## Layout & Naming

```text
tests/golden/
├── README.md
├── <subject>.test.ts
└── snapshots/
    └── <subject>/
        ├── <case>.input.txt
        └── <case>.expected.json
```

## Canonical Semantic Snapshot Rules

1. **Strip or canonicalize volatile fields before diffing**:
   - Normalize line endings (`\r\n` -> `\n`).
   - Replace ephemeral timestamps (`ts`, `updatedAt`, `checkedAt`), random UUIDs/request IDs, PIDs, and temp paths with fixed canonical tokens (e.g., `<TS>`, `<ID>`, `<TMP>`).
   - Sort non-ordered maps/keys deterministically so serialization never depends on object insertion noise.
2. **Exact structural comparisons**: assert `assert.deepEqual` or `assert.equal` against the checked-in golden artifact; avoid weak substring-only assertions.
3. **Strict sanitization**: golden inputs and outputs must NEVER contain real project paths, personal usernames, private domains, internal IPs, or real credentials. Use placeholders such as `/Users/demo/project` and `pocket.example.com`.
4. **Reviewed snapshot updates**: editing existing golden files or tests is protected by `scripts/verify/test-guard.mjs`. Only update a golden snapshot when the behavior change is intentional and reviewed (`ALLOW_TEST_EDIT=1` / `allow-test-edit`).

## Onboarding Template

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function canonicalize(raw: string): string {
  return raw.replace(/\r\n/g, "\n");
}

test("golden: <subject> matches canonical snapshot", () => {
  const input = canonicalize(
    readFileSync(join(here, "snapshots", "<subject>", "basic.input.txt"), "utf8"),
  );
  const expected = JSON.parse(
    readFileSync(join(here, "snapshots", "<subject>", "basic.expected.json"), "utf8"),
  );
  // const actual = transform(input);
  // assert.deepEqual(actual, expected);
  assert.ok(typeof input === "string" && expected !== undefined);
});
```

Run golden suites directly with:

```sh
node --test tests/golden/*.test.ts
```
