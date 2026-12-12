import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";
import * as preview from "../src/lib/filePreview.ts";

// Run the production JSX and actual PanResponder callbacks without a phone or native media access.
const fsModule = "node:fs";
const { readFileSync } = await import(fsModule);
const renderers = new Map<string, string>();
function component(file: string, name: string) {
  let source = renderers.get(file);
  if (!source) {
    const text = readFileSync(new URL(`../src/components/${file}.tsx`, import.meta.url), "utf8");
    source = ts.transpileModule(text, {
      fileName: file + ".tsx",
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    renderers.set(file, source);
  }
  let cursor = 0;
  const slots: unknown[] = [];
  const effects: (() => void)[] = [];
  function ref<T>(value: T) {
    return (slots[cursor++] ??= { current: value }) as { current: T };
  }
  function memo<T>(fn: () => T, deps: unknown[]) {
    const saved = ref<{ deps: unknown[]; value: T } | undefined>(undefined);
    if (!saved.current || deps.some((d, i) => !Object.is(d, saved.current!.deps[i]))) {
      saved.current = { deps, value: fn() };
    }
    return saved.current.value;
  }
  const react = {
    Component: class {}, memo: (value: unknown) => value, useRef: ref, useMemo: memo,
    useCallback: (fn: unknown) => fn,
    useState: (value: unknown) => {
      const state = ref(value);
      return [state.current, (v: unknown) => { state.current = typeof v === "function" ? v(state.current) : v; }];
    },
    useEffect: (fn: () => void, deps: unknown[]) => memo(() => effects.push(fn), deps),
    useLayoutEffect: (fn: () => void) => effects.push(fn),
  };
  const jsx = (type: unknown, props: unknown) => ({ type, props });
  const mocks: Record<string, unknown> = {
    react, "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": { PanResponder: { create: (panHandlers: unknown) => ({ panHandlers }) }, Image: "Image", View: "View" },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ left: 0, right: 0, top: 0, bottom: 0 }) },
    "../theme/theme": { usePalette: () => ({}) }, "../theme/tokens": { space: {}, radius: {}, fonts: {} },
    "../lib/filePreview": preview, "../lib/layoutMetrics": { horizontalPad: () => 0 },
    "./MobileRichPreviewRenderers": { MobileInteractiveImageStage: "Stage" },
  };
  const target: Record<string, (props: object) => ElementNode> = {};
  new Function("exports", "require", source)(target, (module: string) => mocks[module] ?? {});
  return (props: object) => {
    cursor = 0;
    const result = target[name]!(props);
    for (const run of effects.splice(0)) run();
    return result;
  };
}

interface ElementNode {
  type: string;
  // Native event callbacks have different prop and argument shapes.
  props: Record<string, any>;
}
function find(node: ElementNode, type: string): ElementNode | undefined {
  if (node.type === type) return node;
  const children = node.props?.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    if (!child) continue;
    const result = find(child, type);
    if (result) return result;
  }
}
const point = (x: number, y = 300) => ({ pageX: x + 10, pageY: y + 80, locationX: x, locationY: y });
const event = (...touches: ReturnType<typeof point>[]) => ({ nativeEvent: { ...touches[0], touches } });
const stageSize = { w: 400, h: 600 };
const original = { w: 1200, h: 1800 };
function imageStage() {
  const render = component("MobileRichPreviewRenderers", "MobileInteractiveImageStage");
  const props = {
    uri: "file:///sample.png", initialNatural: original, scale: 1, rotationDeg: 0, swipes: 0,
    onScaleChange: (scale: number) => { props.scale = scale; }, onSwipeNext: () => { props.swipes++; },
    onNaturalSize: (size: preview.LightboxSize) => { props.initialNatural = size; },
  };
  const handlers = render(props).props;
  handlers.onLayout({ nativeEvent: { layout: { width: stageSize.w, height: stageSize.h } } });
  const current = () => render(props).props.children[1].props;
  current();
  return { props, handlers, current, transform: () => Object.assign({}, ...current().style.transform) };
}

test("the second finger starts pinch immediately and the image follows its moving midpoint", () => {
  const { handlers: h, transform } = imageStage();
  h.onPanResponderGrant(event(point(250)));
  h.onPanResponderStart?.(event(point(250), point(350)));
  h.onPanResponderMove(event(point(225), point(425)), { dx: 25, dy: 0 });
  assert.deepEqual(transform(), { translateX: -75, translateY: 0, scale: 2, rotate: "0deg" });
});

test("pinch to one-finger pan does not replay previous movement, swipe or reuse an old pinch", () => {
  const { handlers: h, props, transform } = imageStage();
  h.onPanResponderGrant(event(point(150), point(250)));
  h.onPanResponderMove(event(point(100), point(300)), { dx: 70, dy: 0 });
  assert.equal(transform().scale, 2);
  h.onPanResponderEnd?.(event(point(100)), { dx: 70, dy: 0 });
  h.onPanResponderMove(event(point(110)), { dx: 80, dy: 0 });
  assert.equal(transform().translateX, 10);
  h.onPanResponderStart?.(event(point(110), point(190)));
  h.onPanResponderMove(event(point(130), point(170)), { dx: -90, dy: 0 });
  assert.equal(transform().scale, 1);
  h.onPanResponderRelease(event(point(130)), { dx: -90, dy: 0 });
  assert.equal(props.swipes, 0);
  h.onPanResponderGrant(event(point(250)));
  h.onPanResponderMove(event(point(160)), { dx: -90, dy: 0 });
  h.onPanResponderRelease(event(point(160)), { dx: -90, dy: 0 });
  assert.equal(props.swipes, 1);
});

test("double tapping an off-centre detail keeps the tapped pixel under the finger", () => {
  const { handlers: h, transform } = imageStage();
  for (const timestamp of [1000, 1100]) {
    h.onPanResponderGrant(event(point(320, 180)));
    h.onPanResponderRelease({ nativeEvent: { ...point(320, 180), touches: [], timestamp } }, { dx: 0, dy: 0 });
  }
  assert.deepEqual(transform(), { translateX: -180, translateY: 180, scale: 2.5, rotate: "0deg" });
});

test("a downsampled decode cannot shrink known source dimensions", () => {
  const { current, props } = imageStage();
  current().children.props.onLoad({ nativeEvent: { source: { uri: props.uri, width: 400, height: 600 } } });
  assert.deepEqual(props.initialNatural, original);
});

test("late dimensions for the same picture keep zoom while changing pictures resets it", () => {
  const render = component("MobileLightboxModal", "MobileLightboxModal");
  const item = { id: "a", name: "sample", uri: "file:///sample.png" };
  const show = (image: object) => find(render({ visible: true, items: [image], index: 0 }), "Stage")!.props;
  show(item).onScaleChange(2.5);
  const measured = { ...item, width: 1200, height: 1800 };
  show(measured);
  assert.equal(show(measured).scale, 2.5);
  const other = { ...measured, id: "b", uri: "file:///other.png" };
  show(other);
  assert.equal(show(other).scale, 1);
});

test("quarter turns fit the stage before image dimensions arrive, including invalid decoder metadata", () => {
  for (const natural of [null, { w: NaN, h: 800 }, { w: 1200, h: Infinity }]) {
    for (const angle of [-90, 90, 270, 450]) {
      const fit = preview.computeFittedImageBox(natural, stageSize, angle);
      assert.deepEqual(fit.base, { w: 600, h: 400 });
      assert.deepEqual(fit.visual, stageSize);
    }
  }
});

test("a late failure or load for a previous image cannot replace the active picture", () => {
  const { props, current } = imageStage();
  const previous = current().children.props;
  props.uri = "file:///other.png";
  current();
  previous.onError();
  previous.onLoad({ nativeEvent: { source: { uri: "file:///sample.png", width: 500, height: 500 } } });
  assert.equal(current().children.props.source.uri, props.uri);
});

test("non-finite input cannot poison the native transform or cause an endless clamp loop", () => {
  for (const invalid of [NaN, Infinity, -Infinity]) {
    const pan = preview.clampLightboxPan({ scale: 2, x: invalid, y: invalid }, stageSize, { w: invalid, h: 600 });
    assert.deepEqual(pan, { scale: 2, x: 0, y: 0 });
  }
});

test("moving focal points keep clamped edges and centred non-overflow axes across rotations", () => {
  for (const natural of [original, { w: 12000, h: 100 }, { w: 2, h: 8000 }, { w: 1, h: 1 }]) {
    for (const rotation of [0, 90, 180, 270]) {
      const { visual } = preview.computeFittedImageBox(natural, stageSize, rotation);
      for (const scale of [0.1, 0.5, 1, 1.25, 4, 8, 999]) {
        for (let x = -200; x <= 200; x++) {
          const view = preview.zoomLightboxAt({ x: 0, y: 0, scale: 1 }, scale, { x, y: -x }, { x: -x, y: x }, visual, stageSize);
          const limitX = Math.max(0, (visual.w * view.scale - stageSize.w) / 2);
          const limitY = Math.max(0, (visual.h * view.scale - stageSize.h) / 2);
          assert.ok(Math.abs(view.x) <= limitX && Math.abs(view.y) <= limitY);
          assert.ok(view.scale >= preview.MOBILE_LIGHTBOX_MIN_ZOOM && view.scale <= preview.MOBILE_LIGHTBOX_MAX_ZOOM);
        }
      }
    }
  }
});
