import test from "node:test";
import assert from "node:assert/strict";
import {
  ASSISTANT_MESSAGE_MAX_TEXT_CHARS,
  ASSISTANT_QUEUE_LIMITS,
  FAILED_ASSISTANT_ITEM_PREFIX,
  LEGACY_ASSISTANT_MAX_TEXT_CHARS,
  OPTIMISTIC_ASSISTANT_ITEM_PREFIX,
  RELAY_ASSISTANT_SEND_CAPABILITIES,
  areAssistantImagesIdentical,
  buildAssistantImageSignature,
  createAssistantClientMessageId,
  isLocalAssistantPseudoItemId,
  matchPendingAssistantSend,
  normalizeAssistantSendCapabilities,
  parseAssistantStopTarget,
  parseClientMessageId,
  resolveAssistantStopTarget,
  resolveEffectiveAssistantMaxTextChars,
  runBoundedLegacyAssistantStop,
  sliceUtf16WellFormed,
  validateAssistantUserText,
  verifyLegacyAssistantRetryDelivered,
  type AssistantItem,
} from "../src/index.ts";

test("Q01: validateAssistantUserText uses shared protocol limit, never truncates, and preserves well-formed surrogate boundary", () => {
  assert.equal(ASSISTANT_MESSAGE_MAX_TEXT_CHARS, ASSISTANT_QUEUE_LIMITS.maxTextChars);
  const limit = ASSISTANT_MESSAGE_MAX_TEXT_CHARS;

  const overTail = `${"合成文稿。".repeat(limit).slice(0, limit)}请勿公开。`;
  const r1 = validateAssistantUserText(overTail);
  assert.equal(r1.ok, false);
  if (!r1.ok) {
    assert.equal(r1.code, "message_too_long");
    assert.equal(r1.length, overTail.length);
    assert.equal(r1.maxChars, limit);
  }

  const surrogateStraddle = `${"甲".repeat(limit - 1)}🧪请勿公开。`;
  const r2 = validateAssistantUserText(surrogateStraddle);
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.code, "message_too_long");

  const exactEmojiBoundary = `${"甲".repeat(limit - 2)}🧪`;
  assert.equal(exactEmojiBoundary.length, limit);
  const r3 = validateAssistantUserText(exactEmojiBoundary);
  assert.equal(r3.ok, true);
  if (r3.ok) {
    assert.equal(r3.text, exactEmojiBoundary);
    assert.equal(r3.text.isWellFormed(), true);
  }

  const invalidType = validateAssistantUserText(12345);
  assert.equal(invalidType.ok, false);
  if (!invalidType.ok) assert.equal(invalidType.code, "invalid_text");

  // Surrogate-safe preview slicer never splits a high/low surrogate pair
  const preview = sliceUtf16WellFormed(`${"甲".repeat(3)}🧪尾`, 4);
  assert.equal(preview.isWellFormed(), true);
  assert.equal(preview, "甲甲甲");
});

test("Q03: matchPendingAssistantSend matches strictly by clientMessageId and never mis-matches same-text/same-filename from another client", () => {
  const cidA = createAssistantClientMessageId("test");
  const cidB = createAssistantClientMessageId("test");
  assert.notEqual(cidA, cidB);

  const pending = [
    {
      optId: `${OPTIMISTIC_ASSISTANT_ITEM_PREFIX}1`,
      server: "https://pocket.example.com",
      deviceId: "paired-a",
      epoch: 0,
      clientMessageId: cidA,
      text: "请把图里的内容整理成三行",
      attachmentCount: 1,
      attachmentNames: ["red.png"],
      baselineUserIds: new Set<string>(),
      reconciled: false,
    },
  ];

  const otherSameFilename: AssistantItem = {
    id: "u_other_1",
    ts: 1000,
    role: "user",
    text: "请把图里的内容整理成三行",
    clientMessageId: cidB,
    attachments: [{ id: "att_b", kind: "image", name: "red.png", mime: "image/png", size: 90 }],
    sourceDevice: { clientKind: "desktop", viewerPlatform: "macos", viewerDeviceId: "paired-b" },
  };
  assert.equal(
    matchPendingAssistantSend(otherSameFilename, pending, { server: "https://pocket.example.com", epoch: 0, deviceId: "paired-a" }, isLocalAssistantPseudoItemId),
    null,
    "different clientMessageId must NEVER match even with identical text and filename",
  );

  const ownItem: AssistantItem = {
    ...otherSameFilename,
    id: "u_own_1",
    clientMessageId: cidA,
    sourceDevice: { clientKind: "mobile", viewerPlatform: "android", viewerDeviceId: "paired-a" },
  };
  assert.equal(
    matchPendingAssistantSend(ownItem, pending, { server: "https://pocket.example.com", epoch: 0, deviceId: "paired-a" }, isLocalAssistantPseudoItemId)?.optId,
    `${OPTIMISTIC_ASSISTANT_ITEM_PREFIX}1`,
  );

  // Legacy relay without clientMessageId still rejects mismatched viewerDeviceId or attachment filename
  const legacyOtherDevice: AssistantItem = {
    id: "u_legacy_b",
    ts: 1000,
    role: "user",
    text: "请把图里的内容整理成三行",
    attachments: [{ id: "att_b", kind: "image", name: "red.png", mime: "image/png", size: 90 }],
    sourceDevice: { clientKind: "desktop", viewerPlatform: "macos", viewerDeviceId: "paired-b" },
  };
  assert.equal(
    matchPendingAssistantSend(legacyOtherDevice, pending, { server: "https://pocket.example.com", epoch: 0, deviceId: "paired-a" }, isLocalAssistantPseudoItemId),
    null,
  );
  const legacyOtherFile: AssistantItem = {
    id: "u_legacy_file",
    ts: 1000,
    role: "user",
    text: "请把图里的内容整理成三行",
    attachments: [{ id: "att_b", kind: "image", name: "blue.png", mime: "image/png", size: 90 }],
  };
  assert.equal(
    matchPendingAssistantSend(legacyOtherFile, pending, { server: "https://pocket.example.com", epoch: 0, deviceId: "paired-a" }, isLocalAssistantPseudoItemId),
    null,
  );
});

test("Q06: parseClientMessageId, parseAssistantStopTarget, and resolveAssistantStopTarget scope stop requests cleanly", () => {
  assert.equal(parseClientMessageId("ok-cid-1").ok, true);
  assert.equal(parseClientMessageId("bad\nline").ok, false);
  assert.equal(parseClientMessageId("x".repeat(129)).ok, false);
  assert.deepEqual(parseAssistantStopTarget({ targetClientMessageId: "cid-a", targetItemId: "u-1" }), {
    clientMessageId: "cid-a",
    itemId: "u-1",
  });
  assert.equal(parseAssistantStopTarget({}), undefined);

  const pendingTarget = resolveAssistantStopTarget(
    [
      {
        optId: `${OPTIMISTIC_ASSISTANT_ITEM_PREFIX}1`,
        server: "https://pocket.example.com",
        epoch: 0,
        clientMessageId: "cid-inflight",
        text: "A",
        attachmentCount: 0,
        baselineUserIds: new Set(),
        reconciled: false,
      },
    ],
    [{ id: "u-old", ts: 1, role: "user", text: "old", clientMessageId: "cid-old" }],
    { server: "https://pocket.example.com", epoch: 0 },
  );
  assert.deepEqual(pendingTarget, { clientMessageId: "cid-inflight" });

  const canonicalTarget = resolveAssistantStopTarget(
    [],
    [
      { id: "u-1", ts: 1, role: "user", text: "A", clientMessageId: "cid-a" },
      { id: `${FAILED_ASSISTANT_ITEM_PREFIX}2`, ts: 2, role: "user", text: "failed", error: true },
    ],
    { server: "https://pocket.example.com", epoch: 0 },
  );
  assert.deepEqual(canonicalTarget, { itemId: "u-1", clientMessageId: "cid-a" });

  assert.notEqual(
    buildAssistantImageSignature([{ name: "a.png", mime: "image/png", data: "AAAA" }]),
    buildAssistantImageSignature([{ name: "a.png", mime: "image/png", data: "BBBB" }]),
  );

  // Same-name, same-43-byte-length GIF89a swatches differing only in mid-payload RGB bytes MUST NOT collide
  const swatch = (rgb: string) => ({
    name: "样稿.gif",
    mime: "image/gif",
    data: Buffer.from(`47494638396101000100810000000000ffffff${rgb}00000021f90400000000002c00000000010001000002025401003b`, "hex").toString("base64"),
  });
  const redGif = swatch("ff0000");
  const blueGif = swatch("0000ff");
  assert.equal(redGif.data.length, blueGif.data.length);
  assert.equal(areAssistantImagesIdentical([redGif], [redGif]), true);
  assert.equal(areAssistantImagesIdentical([redGif], [blueGif]), false);
  assert.notEqual(buildAssistantImageSignature([redGif]), buildAssistantImageSignature([blueGif]));
});

test("Rolling upgrade: capabilities negotiation, bounded legacy stop timeout, and legacy retry read-back verification", async () => {
  assert.equal(resolveEffectiveAssistantMaxTextChars(null, false), LEGACY_ASSISTANT_MAX_TEXT_CHARS);
  assert.equal(resolveEffectiveAssistantMaxTextChars(RELAY_ASSISTANT_SEND_CAPABILITIES, false), ASSISTANT_MESSAGE_MAX_TEXT_CHARS);
  assert.equal(resolveEffectiveAssistantMaxTextChars(null, true), ASSISTANT_MESSAGE_MAX_TEXT_CHARS);
  assert.deepEqual(normalizeAssistantSendCapabilities(undefined), { maxTextChars: LEGACY_ASSISTANT_MAX_TEXT_CHARS, clientMessageId: false, scopedStop: false });

  // Bounded legacy stop aborts and reports notStoppedYet on hang or network error
  const c1 = new AbortController();
  const timedOut = await runBoundedLegacyAssistantStop(
    () => new Promise(() => {}),
    { hadPendingSend: false, controller: c1, timeoutMs: 25 },
  );
  assert.equal(c1.signal.aborted, true);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.stopped, false);
  assert.equal(timedOut.notStoppedYet, true);
  assert.equal(timedOut.scopedStopSupported, false);

  const c2 = new AbortController();
  const errored = await runBoundedLegacyAssistantStop(
    async () => { throw new Error("network down"); },
    { hadPendingSend: false, controller: c2, timeoutMs: 500 },
  );
  assert.equal(errored.ok, false);
  assert.equal(errored.notStoppedYet, true);

  // Legacy retry read-back distinguishes delivered, undelivered, and uncertain GET failure
  const candidate = {
    server: "https://pocket.example.com",
    deviceId: "paired-a",
    epoch: 0,
    clientMessageId: "cmsg_1",
    text: "请看这张图片。",
    attachmentCount: 1,
    attachmentNames: ["样稿.gif"],
    baselineUserIds: new Set(["u-old"]),
  };
  const found = await verifyLegacyAssistantRetryDelivered(
    async () => ({
      items: [
        { id: "u-old", ts: 1, role: "user", text: "请看这张图片。", attachments: [{ id: "a0", kind: "image", name: "样稿.gif", mime: "image/gif", size: 43 }] },
        { id: "u-new", ts: 2, role: "user", text: "请看这张图片。", attachments: [{ id: "a1", kind: "image", name: "样稿.gif", mime: "image/gif", size: 43 }] },
      ],
      busy: false, ready: true, voice: false, reminders: [],
    }),
    candidate,
  );
  assert.equal(found.ok, true);
  if (found.ok) assert.equal(found.delivered, true);

  const missing = await verifyLegacyAssistantRetryDelivered(
    async () => ({ items: [{ id: "u-old", ts: 1, role: "user", text: "请看这张图片。" }], busy: false, ready: true, voice: false, reminders: [] }),
    candidate,
  );
  assert.equal(missing.ok, true);
  if (missing.ok) assert.equal(missing.delivered, false);

  const uncertain = await verifyLegacyAssistantRetryDelivered(async () => { throw new Error("offline"); }, candidate);
  assert.equal(uncertain.ok, false);
});
