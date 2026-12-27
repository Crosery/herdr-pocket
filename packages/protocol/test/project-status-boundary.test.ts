import assert from "node:assert/strict";
import { test } from "node:test";
import { seeded } from "../../../tests/_seed.ts";
import { privateRpcPayload, readProjectStatus, type ProjectStatusSnapshot } from "../src/index.ts";

// One reproducible sweep over the counts, unknown fields and both Git object id widths.
const CASES = 1_024;
test("project snapshots are reconstructed from allow-listed evidence, never a host-provided status message", () => {
  const next = seeded(CASES);
  const count = () => next(CASES);
  const message = "private field";
  assert.ok(privateRpcPayload("workspace.projectStatus"));
  for (let i = 0; i < CASES; i++) {
    const row = {
      state: "checked", observedAt: 1 + count(),
      sessions: { blocked: count(), working: count(), idle: count(), done: count(), unknown: count() },
      git: { state: "checked", head: "a".repeat(next(2) ? 40 : 64), staged: count(), unstaged: count(), conflicts: count() },
    } satisfies ProjectStatusSnapshot;
    const hostile = { ...row, message, sessions: { ...row.sessions, title: message }, git: { ...row.git, root: message } };
    assert.deepEqual(readProjectStatus(hostile), row);
    const invalid = [NaN, Infinity, -(1 + count()), count() + 0.5, String(count()), null, [], false];
    const field = Object.keys(row.sessions)[next(Object.keys(row.sessions).length)]!;
    assert.equal(readProjectStatus({ ...row, sessions: { ...row.sessions, [field]: invalid[next(invalid.length)] } }), undefined);
    assert.equal(readProjectStatus({ ...row, git: { ...row.git, head: row.git.head + message } }), undefined);
  }
  assert.equal(readProjectStatus({ state: "unavailable", reason: message }), undefined);
  assert.deepEqual(readProjectStatus({ state: "unavailable", reason: "changed", message }), { state: "unavailable", reason: "changed" });
});

test("recovery excerpts and provider diagnostics stay out of generic RPC summaries", () => {
  assert.ok(privateRpcPayload("acp.prompt"));
});
