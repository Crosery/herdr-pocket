import assert from "node:assert/strict";
import test from "node:test";
import { seeded } from "../../../tests/_seed.ts";
import {
  ANNOTATION_LIMITS,
  addPageAnnotation,
  createAnnotationStoreState,
  clearPageAnnotations,
  removeDeliveredAnnotations,
  getPageAnnotations,
  sanitizeElementGrabPayload,
} from "../src/lib/browserAnnotations.ts";

test("annotation delivery removes only acknowledged IDs on the addressed page", () => {
  const pick = seeded(680),
    pages = ["one", "two", "three"],
    model = pages.map(() => [] as string[]);
  const payload = sanitizeElementGrabPayload({ page: {}, target: { tagName: "div" } })!;
  let state = createAnnotationStoreState();
  for (let i = 0; i < 2400; i++) {
    const p = pick(pages.length),
      page = pages[p]!,
      ids = model[p]!;
    const op = pick(20);
    if (op === 0) {
      state = clearPageAnnotations(state, page);
      model[p] = [];
    } else if (op < 4) {
      const sent = ids.filter(() => pick(2) === 0);
      state = removeDeliveredAnnotations(state, page, sent);
      model[p] = ids.filter((id) => !sent.includes(id));
    } else {
      const id = `annotation-${i}`,
        comment = pick(6) ? " note " : " ";
      const next = addPageAnnotation(state, {
        id,
        comment,
        browserPageId: page,
        payload,
        createdAt: "now",
        intent: "question",
      });
      const ok = !!comment.trim() && ids.length < ANNOTATION_LIMITS.annotationsMaxPerPage;
      assert.equal(next.ok, ok);
      if (ok) ids.push(id);
      state = next.state;
    }
    pages.forEach((page, j) =>
      assert.deepEqual(
        getPageAnnotations(state, page).map((x) => x.id),
        model[j]
      )
    );
  }
});
