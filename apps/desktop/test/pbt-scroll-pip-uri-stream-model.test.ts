import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  assertModel,
  assertProperty,
  gen,
  type ModelCommand,
} from "../../../tests/_pbt.ts";
import {
  clampFloatingPipBox,
  resizeFloatingPipBox,
  type FloatingPipBox,
  type PipResizeEdge,
} from "../src/lib/aiBrowserPip.ts";
import {
  CHAT_STICK_BOTTOM_THRESHOLD_PX,
  CHAT_USER_SCROLL_UP_SLOP_PX,
  computeClampedBottomScrollTop,
  computeOverscrollPastBottomPx,
  computeSessionReplacePagination,
  reconcilePinnedChatScroll,
} from "../src/lib/chatLayoutTelemetry.ts";
import {
  computeSecondaryOverlayOffsetPx,
  expandAll,
  floatingDockStore,
  sharedDockOffset,
  tuckAll,
  updateFloatingAiBrowserLayer,
  updateFloatingPortalLayer,
  type FloatingOverlayLayer,
} from "../src/lib/floatingDock.ts";
import {
  looksLikeClickableFilePath,
  parseFileTarget,
  splitFileLineSuffix,
} from "../src/lib/openFileTarget.ts";
import {
  computePortalFrameRect,
  guestPointToStagePoint,
  shouldShowPortalOverlayCursor,
  stagePointToGuestPoint,
  type StageFrameMetrics,
} from "../src/lib/portalStageCoords.ts";
import {
  clampSurrogateSafeIndex,
  createSmoothStreamState,
  normalizeReasoningText,
  splitStableMarkdownPrefix,
  stepSmoothStream,
} from "../src/lib/smoothStream.ts";

describe("PBT Desktop Invariants: Stage Coords, Scroll Telemetry Model, File URI, PiP/Dock, SmoothStream (INV-04b, INV-06, INV-08, INV-09, INV-15)", () => {
  test("INV-04b: portalStageCoords guest<->stage transforms form a finite bijection without -0 and respect overlay cursor exclusivity", () => {
    const metricsGen = gen.record({
      stageWidth: gen.int(100, 3840),
      stageHeight: gen.int(100, 2160),
      contentWidth: gen.int(100, 3840),
      contentHeight: gen.int(100, 2160),
      zoom: gen.float(0.25, 4.0),
      panX: gen.float(-500, 500),
      panY: gen.float(-500, 500),
      ux: gen.float(0, 1),
      uy: gen.float(0, 1),
    });

    assertProperty(
      metricsGen,
      ({ stageWidth, stageHeight, contentWidth, contentHeight, zoom, panX, panY, ux, uy }) => {
        const m: StageFrameMetrics = { stageWidth, stageHeight, contentWidth, contentHeight, zoom, panX, panY };
        const frame = computePortalFrameRect(m);
        assert.ok(Number.isFinite(frame.left) && Number.isFinite(frame.top));
        assert.ok(Number.isFinite(frame.width) && frame.width > 0);
        assert.ok(Number.isFinite(frame.height) && frame.height > 0);
        assert.ok(Number.isFinite(frame.scaleX) && frame.scaleX > 0);
        assert.ok(Number.isFinite(frame.scaleY) && frame.scaleY > 0);

        const gx = ux * contentWidth;
        const gy = uy * contentHeight;
        const stagePt = guestPointToStagePoint(gx, gy, m);
        assert.ok(Number.isFinite(stagePt.x) && Number.isFinite(stagePt.y));
        assert.equal(Object.is(stagePt.x, -0), false);
        assert.equal(Object.is(stagePt.y, -0), false);

        const back = stagePointToGuestPoint(stagePt.x, stagePt.y, m);
        assert.ok(Number.isFinite(back.x) && Number.isFinite(back.y));
        assert.equal(Object.is(back.x, -0), false);
        assert.equal(Object.is(back.y, -0), false);
        assert.ok(Math.abs(back.x - gx) < 1e-4, `x roundtrip drift: ${gx} -> ${back.x}`);
        assert.ok(Math.abs(back.y - gy) < 1e-4, `y roundtrip drift: ${gy} -> ${back.y}`);

        // Strictly interior guest points must roundtrip with inside === true
        if (ux > 0.01 && ux < 0.99 && uy > 0.01 && uy < 0.99) {
          assert.equal(back.inside, true);
        }

        // Far outside letterbox points must have inside === false
        const outside = stagePointToGuestPoint(frame.left - 50, frame.top - 50, m);
        assert.equal(outside.inside, false);
        assert.ok(outside.x >= 0 && outside.x <= contentWidth);
        assert.ok(outside.y >= 0 && outside.y <= contentHeight);
      },
      {
        name: "INV-04b-portal-stage-bijection",
        seed: 4101,
        runs: 180,
        classify: ({ zoom }) => (zoom < 1 ? "zoom_out" : zoom > 1 ? "zoom_in" : "zoom_one"),
        coverage: { zoom_out: 10, zoom_in: 50 },
      },
    );

    // Overlay cursor exclusivity under arbitrary boolean combinations
    assertProperty(
      gen.record({
        hasLiveFrame: gen.bool(0.5),
        controlMode: gen.constantFrom<"view" | "pointer" | "trackpad">("view", "pointer", "trackpad"),
        showRemoteCursor: gen.bool(0.5),
        hovering: gen.bool(0.5),
        agentCursorActive: gen.bool(0.5),
        hasExternalGhostPointer: gen.bool(0.5),
      }),
      (input) => {
        const show = shouldShowPortalOverlayCursor(input);
        if (!input.hasLiveFrame || input.controlMode === "view" || input.hasExternalGhostPointer) {
          assert.equal(show, false);
        }
        if (input.controlMode === "pointer" && input.showRemoteCursor && !input.agentCursorActive) {
          assert.equal(show, false, "must never paint stuck idle remote cursor when agentCursorActive is false");
        }
      },
      { name: "INV-04b-cursor-policy", seed: 4102, runs: 120 },
    );
  });

  test("INV-06: chatLayoutTelemetry stateful model enforces immediate upward-scroll unpin (including 37x -2px micro-scrolls) and elastic overscroll stability", () => {
    interface ScrollSim {
      stickToBottom: boolean;
      scrollTop: number;
      scrollHeight: number;
      clientHeight: number;
      hasSelection: boolean;
    }

    type ScrollCmd = ModelCommand<ScrollSim, ScrollSim, unknown>;

    const cmdGen = gen.oneOf<ScrollCmd>(
      // Streaming content growth
      gen.int(20, 400).map((deltaH) => ({
        name: "resize_growth",
        payload: deltaH,
        run(s) {
          const prevScrollTop = s.scrollTop;
          s.scrollHeight += deltaH;
          const res = reconcilePinnedChatScroll({
            prevStickToBottom: s.stickToBottom,
            prevScrollTop,
            scrollTop: s.scrollTop,
            scrollHeight: s.scrollHeight,
            clientHeight: s.clientHeight,
            hasPrependAnchor: false,
            hasSelectionInside: s.hasSelection,
            source: "resize",
          });
          s.stickToBottom = res.nextStickToBottom;
          if (res.shouldPinToBottom) {
            s.scrollTop = computeClampedBottomScrollTop(s.scrollHeight, s.clientHeight);
          }
        },
      })),
      // Intentional upward micro-scroll (1..40px) — MUST immediately unpin!
      gen.int(1, 40).map((upPx) => ({
        name: "scroll_up",
        payload: upPx,
        check: (s) => s.scrollTop > 0,
        run(s) {
          const maxTop = computeClampedBottomScrollTop(s.scrollHeight, s.clientHeight);
          const prevScrollTop = Math.min(s.scrollTop, maxTop);
          const nextTop = Math.max(0, prevScrollTop - upPx);
          const res = reconcilePinnedChatScroll({
            prevStickToBottom: s.stickToBottom,
            prevScrollTop,
            scrollTop: nextTop,
            scrollHeight: s.scrollHeight,
            clientHeight: s.clientHeight,
            hasPrependAnchor: false,
            hasSelectionInside: s.hasSelection,
            source: "scroll",
          });
          if (nextTop < prevScrollTop) {
            assert.equal(res.nextStickToBottom, false, `upward scroll by ${upPx}px MUST clear stickToBottom`);
            assert.equal(res.shouldPinToBottom, false);
          }
          s.scrollTop = nextTop;
          s.stickToBottom = res.nextStickToBottom;
        },
      })),
      // Elastic overscroll past bottom then settle back to maxScrollTop — MUST NOT falsely unpin!
      gen.int(5, 80).map((overPx) => ({
        name: "elastic_overscroll_settle",
        payload: overPx,
        run(s) {
          const maxTop = computeClampedBottomScrollTop(s.scrollHeight, s.clientHeight);
          const overscrolled = maxTop + overPx;
          assert.equal(computeOverscrollPastBottomPx(overscrolled, s.scrollHeight, s.clientHeight), overPx);
          const res = reconcilePinnedChatScroll({
            prevStickToBottom: s.stickToBottom,
            prevScrollTop: overscrolled,
            scrollTop: maxTop,
            scrollHeight: s.scrollHeight,
            clientHeight: s.clientHeight,
            hasPrependAnchor: false,
            hasSelectionInside: false,
            source: "scroll",
          });
          if (s.stickToBottom) {
            assert.equal(res.nextStickToBottom, true, "settling from elastic overscroll must NOT unpin sticky bottom");
          }
          s.scrollTop = maxTop;
          s.stickToBottom = res.nextStickToBottom;
        },
      })),
      // Scroll down to bottom
      gen.constant<ScrollCmd>({
        name: "scroll_to_bottom",
        payload: null,
        run(s) {
          const prevScrollTop = s.scrollTop;
          const maxTop = computeClampedBottomScrollTop(s.scrollHeight, s.clientHeight);
          const res = reconcilePinnedChatScroll({
            prevStickToBottom: s.stickToBottom,
            prevScrollTop,
            scrollTop: maxTop,
            scrollHeight: s.scrollHeight,
            clientHeight: s.clientHeight,
            hasPrependAnchor: false,
            hasSelectionInside: false,
            source: "scroll",
          });
          s.scrollTop = maxTop;
          s.stickToBottom = res.nextStickToBottom;
        },
      }),
      // Toggle text selection
      gen.bool(0.5).map((sel) => ({
        name: "toggle_selection",
        payload: sel,
        run(s) {
          s.hasSelection = sel;
        },
      })),
    );

    assertModel(cmdGen, {
      name: "INV-06-chat-scroll-stateful-model",
      seed: 6001,
      runs: 120,
      minCommands: 6,
      maxCommands: 24,
      setup: () => {
        const sim: ScrollSim = {
          stickToBottom: true,
          scrollTop: 1200,
          scrollHeight: 1800,
          clientHeight: 600,
          hasSelection: false,
        };
        return { model: sim, sut: sim };
      },
      invariant: (s, _sut, _step, cmd) => {
        const maxTop = computeClampedBottomScrollTop(s.scrollHeight, s.clientHeight);
        assert.ok(s.scrollTop >= 0 && s.scrollTop <= maxTop + 100);
        if (s.stickToBottom && !s.hasSelection && cmd.name !== "toggle_selection") {
          const dist = Math.max(0, maxTop - s.scrollTop);
          assert.ok(dist <= CHAT_STICK_BOTTOM_THRESHOLD_PX, `pinned scroll drifted ${dist}px above bottom`);
        }
      },
    });

    // Explicit 37 x -2px micro-scroll sequence (74px total > threshold, each step = -2px === SLOP)
    let stick = true;
    let top = 2000;
    const scrollHeight = 2600;
    const clientHeight = 600;
    for (let i = 0; i < 37; i += 1) {
      const nextTop = top - CHAT_USER_SCROLL_UP_SLOP_PX;
      const res = reconcilePinnedChatScroll({
        prevStickToBottom: stick,
        prevScrollTop: top,
        scrollTop: nextTop,
        scrollHeight,
        clientHeight,
        hasPrependAnchor: false,
        hasSelectionInside: false,
        source: "scroll",
      });
      stick = res.nextStickToBottom;
      top = nextTop;
      assert.equal(stick, false, `micro-scroll #${i + 1} (-2px) MUST unpin immediately`);
      assert.equal(res.shouldPinToBottom, false);
    }

    // Adversarial non-finite bounds & session_replace pagination continuity
    assert.equal(computeClampedBottomScrollTop(NaN, 500), 0);
    assert.equal(computeOverscrollPastBottomPx(Infinity, 1000, 500), 0);
    const rewindPlan = computeSessionReplacePagination({
      reason: "rewind",
      events: [{ id: "e1", session: "s1", ts: 1, kind: "user_message", text: "hi", pos: "100" }],
      more: true,
      nextBefore: "80",
    });
    assert.equal(rewindPlan.olderCursor, "80");
    const clearPlan = computeSessionReplacePagination({
      reason: "clear",
      events: [{ id: "e1", session: "s1", ts: 1, kind: "user_message", text: "hi", pos: "100" }],
      more: true,
    });
    assert.equal(clearPlan.olderCursor, null);
  });

  test("INV-08: openFileTarget handles arbitrary file URIs, normalizes %2e%2e before cwd stripping, preserves %23/%3F in filenames, and never hijacks tech prose", () => {
    assertProperty(
      gen.record({
        uri: gen.fileUri(),
        cwd: gen.constantFrom("/Users/dev/work_file/repo", "C:/dev/repo", "~/work_file/repo", undefined),
      }),
      ({ uri, cwd }) => {
        const parsed = parseFileTarget(uri, cwd);
        if (parsed) {
          assert.ok(parsed.path.length > 0);
          assert.ok(parsed.title.length > 0);
          if (parsed.absPath) {
            assert.equal(parsed.absPath.includes("/../"), false, `unnormalized traversal in absPath: ${parsed.absPath}`);
          }
          if (parsed.line !== undefined) {
            assert.ok(Number.isFinite(parsed.line) && parsed.line > 0);
          }
          if (parsed.endLine !== undefined && parsed.line !== undefined) {
            assert.ok(parsed.endLine >= parsed.line);
          }
        }
        // splitFileLineSuffix is total
        const split = splitFileLineSuffix(uri);
        assert.equal(typeof split.target, "string");
      },
      { name: "INV-08a-file-uri-coherence", seed: 8001, runs: 180 },
    );

    // Explicit security & encoding invariants:
    // 1. `%2e%2e` MUST be normalized BEFORE comparing against `cwd` so it cannot masquerade as relative under `cwd`!
    const escaped = parseFileTarget("file:///Users/dev/repo/%2e%2e/secret/keys.ts", "/Users/dev/repo");
    assert.ok(escaped);
    assert.equal(escaped.absPath, "/Users/dev/secret/keys.ts");
    assert.equal(escaped.path, "/Users/dev/secret/keys.ts");
    assert.equal(escaped.path.startsWith(".."), false);

    // 2. Percent-encoded `%23` (`#`) and `%3F` (`?`) inside filenames MUST survive while real `#L42` is parsed!
    const hashed = parseFileTarget("file:///Users/dev/repo/src/item%231.ts#L42-L50", "/Users/dev/repo");
    assert.ok(hashed);
    assert.equal(hashed.path, "src/item#1.ts");
    assert.equal(hashed.line, 42);
    assert.equal(hashed.endLine, 50);

    const queried = parseFileTarget("file:///Users/dev/repo/src/what%3F.ts?v=9", "/Users/dev/repo");
    assert.ok(queried);
    assert.equal(queried.path, "src/what?.ts");

    // 3. Tech brand prose tokens never trigger clickable file links
    for (const brand of ["Node.js", "Next.js", "Vue.js", "React.js", "Three.js", "Express.js"]) {
      assert.equal(looksLikeClickableFilePath(brand), false, `tech brand must not be clickable file: ${brand}`);
    }
  });

  test("INV-09: PiP clamp idempotence, 8-edge resize containment, dock tuckAll->expandAll totality, and sharedDockOffset max invariant", () => {
    // 1. clampFloatingPipBox strict idempotence & containment across finite and degenerate parents
    assertProperty(
      gen.record({
        x: gen.nullable(gen.adversarialNumber(-2000, 4000), 0.2),
        y: gen.nullable(gen.adversarialNumber(-2000, 4000), 0.2),
        w: gen.adversarialNumber(-200, 2000),
        h: gen.adversarialNumber(-200, 2000),
        parentW: gen.weighted([
          [75, gen.int(400, 2560)],
          [25, gen.constantFrom(0, 10, 50, 200, NaN, -100)],
        ]),
        parentH: gen.weighted([
          [75, gen.int(300, 1600)],
          [25, gen.constantFrom(0, 10, 50, 200, NaN, -100)],
        ]),
        portrait: gen.bool(0.3),
        collapsed: gen.bool(0.2),
        measured: gen.bool(0.3),
      }),
      ({ x, y, w, h, parentW, parentH, portrait, collapsed, measured }) => {
        const opts = { portrait, collapsed, measured };
        const clamped1 = clampFloatingPipBox({ x, y, w, h }, parentW, parentH, opts);
        assert.ok(
          Number.isFinite(clamped1.x) &&
            Number.isFinite(clamped1.y) &&
            Number.isFinite(clamped1.w) &&
            Number.isFinite(clamped1.h),
        );
        const safePW = Number.isFinite(parentW) ? Math.max(0, Math.floor(parentW)) : 0;
        const safePH = Number.isFinite(parentH) ? Math.max(0, Math.floor(parentH)) : 0;
        assert.ok(clamped1.x >= 0 && clamped1.x + clamped1.w <= safePW + 1e-6);
        assert.ok(clamped1.y >= 0 && clamped1.y + clamped1.h <= safePH + 1e-6);

        // Strict idempotence!
        const clamped2 = clampFloatingPipBox(clamped1, parentW, parentH, opts);
        assert.deepEqual(clamped2, clamped1);
      },
      { name: "INV-09a-pip-clamp-idempotence", seed: 9001, runs: 180 },
    );

    // 2. resizeFloatingPipBox keeps result strictly inside parent across all 8 resize edges
    assertProperty(
      gen.record({
        edge: gen.constantFrom<PipResizeEdge>("n", "s", "e", "w", "ne", "nw", "se", "sw"),
        dx: gen.float(-1000, 1000),
        dy: gen.float(-1000, 1000),
        parentW: gen.int(500, 2000),
        parentH: gen.int(400, 1400),
        portrait: gen.bool(0.4),
      }),
      ({ edge, dx, dy, parentW, parentH, portrait }) => {
        const start: FloatingPipBox = clampFloatingPipBox({ x: null, y: null, w: 352, h: 248 }, parentW, parentH, { portrait });
        const resized = resizeFloatingPipBox(start, edge, dx, dy, parentW, parentH, portrait);
        assert.ok(Number.isFinite(resized.x) && Number.isFinite(resized.y));
        assert.ok(resized.x >= 0 && resized.x + resized.w <= parentW);
        assert.ok(resized.y >= 0 && resized.y + resized.h <= parentH);
      },
      { name: "INV-09b-pip-resize-containment", seed: 9002, runs: 140 },
    );

    // 3. sharedDockOffset equals exact max of untucked AI browser overlays across all agents
    const layerGen = gen.record({
      aiBrowserCount: gen.int(0, 3),
      aiBrowserHeight: gen.int(0, 500),
      aiBrowserExpanded: gen.bool(0.5),
      portalCount: gen.int(0, 2),
      urgentHandoff: gen.bool(0.2),
    });

    assertProperty(
      gen.record({
        a1: layerGen,
        a2: layerGen,
        a3: layerGen,
        t1: gen.bool(0.4),
        t2: gen.bool(0.4),
        t3: gen.bool(0.4),
      }),
      ({ a1, a2, a3, t1, t2, t3 }) => {
        const layersByAgent: Record<string, FloatingOverlayLayer> = { a1, a2, a3 };
        const tuckedByAgent: Record<string, boolean> = { a1: t1, a2: t2, a3: t3 };
        for (const key of ["a1", "a2", "a3"] as const) {
          const actual = sharedDockOffset({ layersByAgent, tuckedByAgent }, key);
          if (tuckedByAgent[key] || layersByAgent[key]!.portalCount <= 0) {
            assert.equal(actual, 0);
          } else {
            const pc = layersByAgent[key]!.portalCount;
            const expected = Math.max(
              0,
              ...Object.entries(layersByAgent)
                .filter(([owner, layer]) => layer.aiBrowserCount > 0 && !tuckedByAgent[owner])
                .map(([, layer]) => computeSecondaryOverlayOffsetPx({ ...layer, portalCount: pc })),
            );
            assert.equal(actual, expected);
          }
        }
      },
      { name: "INV-09c-shared-dock-offset-max", seed: 9003, runs: 140 },
    );

    // 4. Floating dock tuckAll -> expandAll restore totality across arbitrary active keys
    const prevSnapshot = floatingDockStore.get();
    try {
      floatingDockStore.set({ tuckedByAgent: {}, pinnedOpenByAgent: {}, layersByAgent: {} });
      updateFloatingAiBrowserLayer("agent-A", { count: 1, height: 248, expanded: true, urgentHandoff: false });
      updateFloatingPortalLayer("agent-B", { count: 1 });
      tuckAll();
      let st = floatingDockStore.get();
      assert.equal(st.tuckedByAgent["agent-A"], true);
      assert.equal(st.tuckedByAgent["agent-B"], true);
      expandAll();
      st = floatingDockStore.get();
      assert.equal(st.tuckedByAgent["agent-A"], false);
      assert.equal(st.tuckedByAgent["agent-B"], false);
      assert.equal(st.pinnedOpenByAgent["agent-A"], true);
      assert.equal(st.pinnedOpenByAgent["agent-B"], true);
    } finally {
      floatingDockStore.set(prevSnapshot);
    }
  });

  test("INV-15: smoothStream preserves grapheme/surrogate/ZWJ clusters, converges monotonically, and respects CommonMark 0..3-space fence conservation", () => {
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });

    // 1. Grapheme cluster & surrogate-pair boundary safety
    assertProperty(
      gen.unicodeString({ minLength: 1, maxLength: 30 }),
      (text) => {
        const boundaries = new Set<number>([0, text.length]);
        for (const part of seg.segment(text)) {
          boundaries.add(part.index);
          boundaries.add(part.index + part.segment.length);
        }

        let prevOut = 0;
        for (let raw = 0; raw <= text.length; raw += 1) {
          const safe = clampSurrogateSafeIndex(text, raw);
          assert.ok(safe >= 0 && safe <= text.length);
          assert.ok(boundaries.has(safe), `split inside grapheme cluster at ${safe} for ${JSON.stringify(text)}`);
          assert.ok(safe >= prevOut, `clampSurrogateSafeIndex non-monotonic: ${prevOut} -> ${safe}`);
          // Idempotent on safe boundary
          assert.equal(clampSurrogateSafeIndex(text, safe), safe);
          prevOut = safe;
        }
      },
      { name: "INV-15a-grapheme-safety", seed: 15001, runs: 140 },
    );

    // 2. Monotonicity & finite-frame convergence of stepSmoothStream
    assertProperty(
      gen.record({
        text: gen.unicodeString({ minLength: 1, maxLength: 80 }),
        frameDtMs: gen.constantFrom(4.16, 8.33, 16.67, 33.33, 100),
      }),
      ({ text, frameDtMs }) => {
        let state = createSmoothStreamState(0);
        let t = 1000;
        let lastLen = 0;
        for (let frame = 0; frame < 600; frame += 1) {
          t += frameDtMs;
          const step = stepSmoothStream(state, text, t);
          assert.ok(step.state.displayedLen >= lastLen, "stepSmoothStream must be monotonically non-decreasing");
          assert.equal(text.startsWith(step.displayedText), true, "displayedText must always be an exact prefix of targetText");
          lastLen = step.state.displayedLen;
          state = step.state;
          if (!step.active) break;
        }
        assert.equal(state.displayedLen, text.length, "stepSmoothStream must converge to full text");
      },
      { name: "INV-15b-smooth-stream-convergence", seed: 15002, runs: 80 },
    );

    // 3. CommonMark fence conservation in splitStableMarkdownPrefix & code preservation in normalizeReasoningText
    assertProperty(
      gen.markdownDoc({ maxBlocks: 6 }),
      (doc) => {
        const split = splitStableMarkdownPrefix(doc);
        if (split.splitIndex > 0) {
          // Exact lossless reconstruction (accounting for optional \r before \n)
          const sep = doc.charCodeAt(split.splitIndex - 1) === 13 ? "\r\n" : "\n";
          assert.equal(`${split.stable}${sep}${split.tail}`, doc, "splitStableMarkdownPrefix must conserve exact bytes");

          // Verify stable prefix ends with NO unclosed CommonMark 0..3-space fence!
          let fenceChar = 0;
          let fenceLen = 0;
          for (const rawLine of split.stable.split("\n")) {
            const line = rawLine.replace(/\r$/, "");
            const m = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
            if (fenceLen === 0) {
              if (m) {
                const ch = m[2]!.charCodeAt(0);
                if (ch === 96 && m[3]!.includes("`")) continue;
                fenceChar = ch;
                fenceLen = m[2]!.length;
              }
            } else if (m && m[2]!.charCodeAt(0) === fenceChar && m[2]!.length >= fenceLen && m[3]!.trim() === "") {
              fenceChar = 0;
              fenceLen = 0;
            }
          }
          assert.equal(fenceLen, 0, `splitStableMarkdownPrefix split inside an open code fence:\nSTABLE:\n${split.stable}`);
        } else {
          assert.equal(split.stable, "");
          assert.equal(split.tail, doc);
        }

        // normalizeReasoningText must be total and preserve fenced code blocks & inline code verbatim
        const norm = normalizeReasoningText(doc);
        assert.equal(typeof norm, "string");
        if (doc.includes("`inline **code****kept**`")) {
          assert.ok(norm.includes("`inline **code****kept**`"), "inline code span must never be split by **** normalizer");
        }
      },
      { name: "INV-15c-markdown-fence-conservation", seed: 15003, runs: 160 },
    );
  });
});
