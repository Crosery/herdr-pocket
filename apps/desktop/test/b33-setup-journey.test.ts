import assert from "node:assert/strict";
import { test } from "node:test";
import { createDefaultUserLifecycleState } from "@herdr-pocket/protocol";
import { introductionDecision, pendingEnrollment } from "../src/lib/setupJourney";

const fresh = { onboarding: "new", lastServer: null };
const oauth = { device: { id: "viewer" } };
const progress = { tutorialStatus: 0 as const, lifecycle: createDefaultUserLifecycleState() };

test("官方登录先等 welcome；不在没有同步结果时判为新用户", () => {
  const waiting = pendingEnrollment(fresh, oauth, oauth.device.id);
  assert.ok(waiting);
  assert.equal(introductionDecision(waiting), "wait");
  assert.equal(introductionDecision(waiting, progress), "show");
  assert.equal(introductionDecision(waiting, {}), "resume");
  assert.equal(introductionDecision(waiting, { tutorialStatus: 0 }), "resume");
});

test("邀请配对回包含进度时直接判断，不保留会话或账户字段", () => {
  const authenticated = { ...oauth, ...progress, account: { name: "viewer" } };
  const task = pendingEnrollment(fresh, authenticated, oauth.device.id);
  assert.deepEqual(task, progress);
  assert.equal(introductionDecision(task), "show");
  assert.ok(pendingEnrollment({ ...fresh, onboarding: "later" }, oauth, oauth.device.id));
});

test("已用过的工作台、跳过或完成助理设置，任一端有进度均不重播", () => {
  const previouslySeen = [
    ...([1, 2] as const).map(tutorialStatus => ({ ...progress, tutorialStatus })),
    ...(["in_progress", "skipped", "completed"] as const).map(status => ({
      ...progress, lifecycle: { ...progress.lifecycle, onboarding: { ...progress.lifecycle.onboarding, status } },
    })),
    { ...progress, lifecycle: { ...progress.lifecycle, onboarding: {
      ...progress.lifecycle.onboarding, completedVersion: progress.lifecycle.onboarding.flowVersion,
    } } },
  ];
  for (const past of previouslySeen) {
    assert.equal(introductionDecision(progress, past), "resume");
    assert.equal(introductionDecision(past, progress), "resume");
    assert.equal(introductionDecision({}, past), "resume");
  }
});

test("已有本机配置、恢复会话、切换设备和登出不启动首登流程", () => {
  assert.equal(pendingEnrollment({ ...fresh, onboarding: "done" }, oauth, oauth.device.id), null);
  assert.equal(pendingEnrollment({ ...fresh, lastServer: "https://pocket.example.com" }, oauth, oauth.device.id), null);
  assert.equal(pendingEnrollment(fresh, undefined, oauth.device.id), null);
  assert.equal(pendingEnrollment(fresh, oauth, "other-viewer"), null);
  assert.equal(pendingEnrollment(fresh, oauth, null), null);
});
