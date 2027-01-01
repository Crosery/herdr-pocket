// gh api --paginate --slurp supplies one array per page, newest first.
// A preview can compare against either channel. A stable cut must compare
// against a published stable predecessor, even after a long preview cycle.
import { json } from "node:stream/consumers";

function previousTag(pages, current, preview) {
  const versionTag = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
  if (!versionTag.test(current) || !["true", "false"].includes(preview)) return;
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) return;
  for (const page of pages) {
    for (const release of page) {
      if (typeof release?.draft !== "boolean" || typeof release.prerelease !== "boolean" ||
          typeof release.tag_name !== "string") return;
      if (release.draft || release.tag_name === current || (preview === "false" && release.prerelease)) continue;
      // Do not silently skip a malformed comparison target and regress the baseline.
      return versionTag.test(release.tag_name) ? release.tag_name : undefined;
    }
  }
}

// Only a validated tag reaches the workflow. Never log release bodies or
// JSON parse errors: they may contain parts of the remote response.
const pages = await json(process.stdin).catch(() => null);
const tag = previousTag(pages, process.env.TAG, process.env.PRERELEASE);
if (tag) console.log(tag);
else process.exitCode = 1;
