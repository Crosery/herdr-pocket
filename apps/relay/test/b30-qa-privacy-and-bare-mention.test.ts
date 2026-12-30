import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { redactTeaConsultSecrets } from "../src/assistant/teaTools.ts";
import { redactOutboundSecrets } from "../src/assistant/outboundFormatters.ts";

describe("beta.30 QA regression: Tea privacy wall post-eventlog local path redaction", () => {
  test("strips local secret filenames both before and after eventlog <redacted> username scrubbing", () => {
    const rawMac = "我看到密钥在 /Users/alice/private/prod.env 和 /home/bob/.secrets/db.key";
    const rawWin = "路径 C:\\Users\\alice\\secrets\\prod.env";

    // Order A: outbound redaction first (turns /Users/alice/... into /Users/<redacted>/...) -> Tea redaction
    const postEventlogMac = redactTeaConsultSecrets(redactOutboundSecrets(rawMac));
    assert.equal(postEventlogMac.includes("prod.env"), false, `leaked filename: ${postEventlogMac}`);
    assert.equal(postEventlogMac.includes("db.key"), false, `leaked filename: ${postEventlogMac}`);
    assert.match(postEventlogMac, /\[REDACTED_LOCAL_PATH\]/);

    // Order B: Tea redaction first -> outbound redaction
    const teaFirstMac = redactOutboundSecrets(redactTeaConsultSecrets(rawMac));
    assert.equal(teaFirstMac.includes("prod.env"), false, `leaked filename: ${teaFirstMac}`);
    assert.equal(teaFirstMac.includes("db.key"), false, `leaked filename: ${teaFirstMac}`);

    // Windows paths including pre-redacted <redacted> username placeholder
    const postWin = redactTeaConsultSecrets("C:\\Users\\<redacted>\\secrets\\prod.env");
    assert.equal(postWin.includes("prod.env"), false, `leaked Windows filename: ${postWin}`);
    const fullWin = redactTeaConsultSecrets(redactOutboundSecrets(rawWin));
    assert.equal(fullWin.includes("prod.env"), false, `leaked Windows filename: ${fullWin}`);
  });
});
