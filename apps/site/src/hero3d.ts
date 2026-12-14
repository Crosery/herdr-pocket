import * as THREE from "three";

// A single orthographic model. The host floats in an exploded view, with the
// viewing devices on two inclined orbits. All dimensions are in model space.
const TAU = Math.PI * 2;
const MAX_DPR = 1.25;
const MODEL_WIDTH = 6.5;

// Two soft boxes and a long strip light instead of an HDR environment map or
// refraction pass. Use view-space normals so highlights follow the parallax.
function surface(finish: "silver" | "obsidian" | "glass") {
  const glass = finish === "glass";
  return new THREE.ShaderMaterial({
    uniforms: { black: { value: Number(finish === "obsidian") }, glass: { value: Number(glass) } },
    transparent: glass,
    depthWrite: !glass,
    vertexShader: /* glsl */ `
      varying vec3 n, p;
      void main() {
        n = normalMatrix * normal;
        p = (modelViewMatrix * vec4(position, 1.)).xyz;
        gl_Position = projectionMatrix * vec4(p, 1.);
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 n, p;
      uniform float black, glass;
      void main() {
        vec3 N = normalize(n);
        vec3 R = reflect(vec3(0.,0.,-1.), N);
        float u = R.x + R.y * .34 + p.x * .15 - p.y * .05;
        float rim = pow(clamp(1. - N.z, 0., 1.), 3.);
        float soft = smoothstep(-.25,.85, R.y + p.y * .17);
        float strip = 1.-smoothstep(.02,.23,abs(u+.44));
        float side = smoothstep(.64,.86,u);
        float key = max(0.,dot(N,normalize(vec3(-.45,.85,.42))));
        float sweep = p.x*.63 + p.y*.22 + R.x*.52;
        float foil = .36*smoothstep(-1.,-.06,sweep) - .27*smoothstep(-.09,.55,sweep) + .33*smoothstep(.5,1.32,sweep);
        float metal = .042 + key*.24 + soft*.17 + strip*.50 + side*.55 + foil;
        float ink = .002 + key*.009 + soft*.012 + strip*.052 + side*.12 + foil*.062;
        float value = mix(metal,ink,black) + rim*.28;
        vec3 color = vec3(value) * vec3(.95,.98,1.035);
        gl_FragColor = vec4(color, mix(1., .24 + strip*.24 + rim*.25, glass));
        #include <colorspace_fragment>
      }`,
  });
}

function rounded(w: number, h: number, r: number) {
  const x = w / 2 - r,
    y = h / 2 - r;
  const outline = new THREE.Shape();
  outline.absarc(x, y, r, 0, TAU / 4, false);
  outline.absarc(-x, y, r, TAU / 4, TAU / 2, false);
  outline.absarc(-x, -y, r, TAU / 2, TAU * 0.75, false);
  outline.absarc(x, -y, r, TAU * 0.75, TAU, false);
  outline.closePath();
  return outline;
}

function makeModel() {
  const model = new THREE.Group();
  const silver = surface("silver"),
    obsidian = surface("obsidian"),
    glass = surface("glass");
  const face = surface("silver");
  const prompt = new THREE.MeshBasicMaterial();
  const guide = new THREE.LineBasicMaterial({ transparent: true, depthWrite: false, opacity: 0.35 });
  const line = new THREE.LineBasicMaterial({ transparent: true, depthWrite: false, opacity: 0.82 });
  const detail = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.74 });
  const etch = new THREE.MeshBasicMaterial({ color: 0x282b30 });
  const dot = new THREE.SphereGeometry(1, 32, 20);
  const bar = new THREE.BoxGeometry();
  const ball = (at: THREE.Object3D, mat: THREE.Material, size: number) => {
    const node = new THREE.Mesh(dot, mat);
    node.scale.setScalar(size);
    at.add(node);
    return node;
  };
  const slab = (at: THREE.Object3D, mat: THREE.Material, w: number, h: number, thickness: number, radius: number) => {
    const b = Math.min(thickness * 0.22, 0.036);
    const geometry = new THREE.ExtrudeGeometry(rounded(w - 2 * b, h - 2 * b, radius - b), {
      depth: thickness - 2 * b,
      bevelSize: b,
      bevelThickness: b,
      bevelSegments: 3,
      curveSegments: 8,
    });
    geometry.center();
    const part = new THREE.Mesh(geometry, mat);
    at.add(part);
    return part;
  };
  const mark = (at: THREE.Object3D, mat: THREE.Material, x: number, y: number, z: number, w: number, h: number, angle = 0) => {
    const piece = new THREE.Mesh(bar, mat);
    piece.scale.set(w, h, 0.004);
    piece.position.set(x, y, z);
    piece.rotation.z = angle;
    at.add(piece);
  };
  const edge = (at: THREE.Object3D, mat: THREE.LineBasicMaterial, w: number, h: number, r: number, z: number) => {
    const geometry = new THREE.BufferGeometry().setFromPoints(rounded(w, h, r).getPoints(12));
    const loop = new THREE.LineLoop(geometry, mat);
    loop.position.z = z;
    at.add(loop);
  };

  const hub = new THREE.Group();
  model.add(hub);
  hub.rotation.set(-1.02, 0, -0.65);
  slab(hub, silver, 2.52, 2.52, 0.16, 0.25).position.z = -0.62;
  slab(hub, obsidian, 2.42, 2.42, 0.36, 0.22).position.z = -0.36;
  slab(hub, glass, 2.57, 2.57, 0.055, 0.26).position.z = 0.02;
  edge(hub, line, 2.57, 2.57, 0.26, 0.05);
  slab(hub, obsidian, 1.86, 1.86, 0.16, 0.16).position.z = 0.17;
  const liner = slab(hub, obsidian, 2.38, 2.38, 0.061, 0.21);
  const lid = slab(hub, face, 2.54, 2.54, 0.17, 0.25);
  mark(lid, prompt, -0.22, 0.11, 0.087, 0.39, 0.083, -0.7);
  mark(lid, prompt, -0.22, -0.11, 0.087, 0.39, 0.083, 0.7);
  mark(lid, prompt, 0.23, -0.2, 0.087, 0.41, 0.083);
  for (const x of [-0.8, -0.69, -0.58]) ball(hub, silver, 0.027).position.set(x, -1.21, -0.36);

  // Machine the side vents and keyboard into a single face each.
  function grid(parent: THREE.Object3D, rows: number, columns: number, dx: number, dy: number) {
    const cells: THREE.Shape[] = [];
    for (let j = 0; j < rows; j++)
      for (let i = 0; i < columns; i++) {
        const x = (i - columns / 2) * dx,
          y = (j - rows / 2) * dy;
        const key = new THREE.Shape();
        key.moveTo(x, y);
        key.lineTo(x + dx * 0.88, y);
        key.lineTo(x + dx * 0.88, y + dy * 0.8);
        key.lineTo(x, y + dy * 0.8);
        cells.push(key);
      }
    const panel = new THREE.Mesh(new THREE.ShapeGeometry(cells), etch);
    parent.add(panel);
    return panel;
  }
  const vents = grid(hub, 1, 18, 0.067, 0.175);
  vents.rotation.y = Math.PI / 2;
  vents.rotation.z = Math.PI / 2;
  vents.position.set(1.211, 0.12, -0.36);

  function screen(w: number, h: number, kind: "phone" | "laptop") {
    const phone = kind === "phone";
    const frame = new THREE.Group();
    model.add(frame);
    const r = phone ? 0.135 : 0.105;
    slab(frame, glass, w, h, 0.057, r);
    edge(frame, line, w, h, r, 0.03);
    edge(frame, guide, w, h, r, -0.03);
    edge(frame, guide, w - 0.108, h - 0.108, r - 0.048, 0.031);
    if (phone) {
      mark(frame, detail, 0, h * 0.425, 0.032, w * 0.24, 0.028);
      mark(frame, detail, 0, -h * 0.426, 0.032, w * 0.29, 0.013);
    } else {
      mark(frame, detail, 0, h * 0.32, 0.032, w * 0.86, 0.01);
      for (const x of [-0.39, -0.35, -0.31]) ball(frame, detail, 0.014).position.set(w * x, h * 0.385, 0.031);
      const base = slab(frame, silver, w + 0.035, 1.15, 0.05, 0.08);
      base.rotation.x = -1.34;
      base.position.set(0, -h / 2 - 0.13, 0.56);
      const pad = new THREE.Group();
      pad.position.y = -0.33;
      base.add(pad);
      edge(pad, line, 0.57, 0.31, 0.032, 0.026);
      grid(base, 5, 13, 0.121, 0.112).position.set(0, 0.19, 0.026);
    }
    const pitch = phone ? 0.135 : 0.099;
    for (const [i, len] of [0.32, 0.56, 0.46, 0.21].entries()) {
      const offset = i === 1 || i === 2 ? -0.242 : -0.33;
      mark(frame, detail, w * (offset + len / 2), h * 0.16 - i * pitch, 0.031, w * len, 0.018);
    }
    return frame;
  }
  const phone = screen(0.865, 1.736, "phone");
  phone.position.set(-2.39, 0, 0.35);
  phone.rotation.set(0.34, 0.67, 0.03);
  const laptop = screen(1.81, 1.12, "laptop");
  laptop.position.set(2.52, 0, 0.36);
  laptop.rotation.set(0.44, -0.57, -0.01);

  function orbit(radius: number, tilt: number, roll: number) {
    const plane = new THREE.Group();
    plane.rotation.set(tilt, 0, roll, "ZXY");
    model.add(plane);
    const path = new THREE.EllipseCurve(0, 0, radius, radius);
    plane.add(new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(path.getPoints(180)), guide));
    return (material: THREE.Material, size: number, phase: number, rate: number) => {
      const node = ball(plane, material, size);
      return (seconds: number) => {
        const theta = phase + 0.24 * Math.sin(seconds * rate);
        node.position.set(radius * Math.cos(theta), radius * Math.sin(theta), 0);
      };
    };
  }
  const inner = orbit(2.87, 0.84, -0.51);
  const outer = orbit(3.35, 1.02, 0.6);
  const satellites = [
    outer(obsidian, 0.235, 0.45, 0.26),
    outer(silver, 0.17, 3.62, 0.26),
    inner(silver, 0.106, 1.83, -0.22),
    inner(obsidian, 0.082, 5.01, -0.22),
  ];
  return {
    model,
    theme(dark: boolean) {
      face.uniforms.black.value = dark ? 0.95 : 0;
      prompt.color.set(dark ? 0xe3e6ec : 0x232529);
      detail.color.set(dark ? 0xe9edf5 : 0x262b33);
      guide.color.set(dark ? 0x9ca3b0 : 0x676c73);
      line.color.set(dark ? 0xe1e5eb : 0x3d4146);
    },
    move(t: number, mouse: THREE.Vector2) {
      model.rotation.set(-mouse.y * 0.085, mouse.x * 0.135, 0);
      hub.position.y = Math.sin(t * 0.62) * 0.05;
      lid.position.z = 0.68 + Math.sin(t * 0.62) * 0.045;
      liner.position.z = lid.position.z - 0.114;
      phone.position.y = 1.18 + Math.sin(t * 0.52) * 0.08;
      laptop.position.y = -1.24 - Math.sin(t * 0.52) * 0.08;
      for (const advance of satellites) advance(t);
    },
  };
}

// Leave room for the inclined laptop and the furthest point of the orbit as
// the view tilts. Keep the static backdrop out of the multisampled GL buffer.
const FRAMING = 1.13;
const HALF_VIEW = (MODEL_WIDTH * FRAMING) / 2;
const IDLE_FPS = 30; // Ambient drift moves less than one CSS pixel per frame.
const FOLLOW_RATE = 6; // Exponential damping, independent of refresh rate.
const MAX_STEP = 0.1; // Pause instead of jumping forward after a long main-thread stall.
const AMBIENT_INTERVAL = 1000 / IDLE_FPS - 1; // Allow for sub-millisecond rAF jitter.
const SETTLED = 0.003; // Below a fraction of a screen pixel at the largest stage.
// Retain the old two-second sampling window at 60 Hz. On a slow device keep
// the illustration as a still. Sample display callbacks, not our capped draws.
const SAMPLE_FRAMES = 120;
const SLOW_FRAME = 1000 / 40;

export function startHero3D(host: HTMLElement): () => void {
  const hero = host.closest<HTMLElement>(".hero") ?? host.parentElement ?? host;
  const stage = hero.querySelector<HTMLElement>("#stage");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("webgl2", { alpha: true, antialias: true, powerPreference: "low-power" });
  if (!context) return () => {};
  const renderer = new THREE.WebGLRenderer({ canvas, context });
  const field = document.createElement("div");
  field.setAttribute("aria-hidden", "true");
  field.style.cssText = "position:absolute;inset:0;overflow:hidden;pointer-events:none";
  canvas.style.cssText =
    "position:absolute;inset:var(--cy) auto auto var(--cx);transform:translate(-50%,-50%);pointer-events:none";
  field.appendChild(canvas);
  host.appendChild(field);

  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-HALF_VIEW, HALF_VIEW, HALF_VIEW, -HALF_VIEW, 0.1, 32);
  camera.position.z = 12;
  const view = makeModel();
  scene.add(view.model);
  const target = new THREE.Vector2();
  const pointer = new THREE.Vector2();
  let visible = false,
    disposed = false,
    hasSize = false;
  let last = 0,
    seconds = 0,
    raf = 0;
  let previous = 0,
    sampled = 0,
    slow = 0;
  const animated = () => !motion.matches && (sampled < SAMPLE_FRAMES || slow <= SAMPLE_FRAMES / 2);

  function draw(now: number) {
    raf = 0;
    if (disposed || !hasSize || !visible || document.hidden || renderer.getContext().isContextLost()) return;
    if (animated()) {
      if (previous && sampled < SAMPLE_FRAMES) {
        sampled++;
        if (now - previous > SLOW_FRAME) slow++;
      }
      previous = now;
      raf = requestAnimationFrame(draw);
      const elapsed = last ? now - last : 0;
      if (last && elapsed < AMBIENT_INTERVAL && pointer.distanceToSquared(target) < SETTLED * SETTLED) return;
      const dt = Math.min(elapsed / 1000, MAX_STEP);
      seconds += dt;
      pointer.lerp(target, 1 - Math.exp(-FOLLOW_RATE * dt));
    }
    last = now;
    view.move(seconds, pointer);
    renderer.render(scene, camera);
    if (!canvas.classList.contains("is-ready")) canvas.classList.add("is-ready");
  }
  function refresh() {
    if (disposed) return;
    previous = last = 0;
    cancelAnimationFrame(raf);
    if (visible && hasSize && !document.hidden) raf = requestAnimationFrame(draw);
  }
  function resize() {
    if (disposed) return;
    const { width, height, left, top } = host.getBoundingClientRect();
    const box = stage?.getBoundingClientRect();
    hasSize = width > 0 && height > 0;
    if (!hasSize) return refresh();
    // The entrance animation scales #stage around its centre. Read the
    // untransformed size so a lazy import cannot lock in an in-between scale.
    const stageSize = stage ? Math.min(stage.offsetWidth, stage.offsetHeight) : 0;
    const fit = box && stageSize > 0;
    const stacked = height >= width;
    const x = fit ? box.left - left + box.width / 2 : width * (stacked ? 0.5 : 0.74);
    const y = fit ? box.top - top + box.height / 2 : height * 0.5;
    const size = fit ? stageSize : Math.min(width * (stacked ? 0.87 : 0.45), height * 0.82);
    const side = Math.ceil(size * FRAMING);
    const dpr = Math.min(window.devicePixelRatio, MAX_DPR);
    if (canvas.width !== Math.floor(side * dpr) || renderer.getPixelRatio() !== dpr) {
      renderer.setDrawingBufferSize(side, side, dpr);
    }
    canvas.style.width = canvas.style.height = `${side}px`;
    field.style.setProperty("--cx", `${x}px`);
    field.style.setProperty("--cy", `${y}px`);
    field.style.setProperty("--size", `${size}px`);
    refresh();
  }
  function theme() {
    const dark = document.documentElement.dataset.theme === "dark";
    const shadow = dark ? "#000b" : "#1b233222";
    const glow = dark ? "#23272c" : "#e4e7ea";
    const base = dark ? "#0B0C0E" : "#FAFAFA";
    field.style.background = `
      radial-gradient(ellipse calc(var(--size)*.35) calc(var(--size)*.046) at var(--cx) calc(var(--cy) + var(--size)*.445), ${shadow}, transparent),
      radial-gradient(circle calc(var(--size)*.7) at var(--cx) var(--cy), ${glow}, transparent),
      ${base}`;
    view.theme(dark);
    refresh();
  }
  const events = new AbortController();
  const { signal } = events;
  hero.addEventListener(
    "pointermove",
    (e) => {
      if (!animated() || e.pointerType === "touch" || !visible || !hasSize) return;
      const r = hero.getBoundingClientRect();
      if (r.width && r.height) target.set(((e.clientX - r.left) * 2) / r.width - 1, 1 - ((e.clientY - r.top) * 2) / r.height);
    },
    { signal, passive: true },
  );
  hero.addEventListener("pointerleave", () => target.set(0, 0), { signal });
  document.addEventListener("visibilitychange", refresh, { signal });
  window.addEventListener("resize", resize, { signal });
  canvas.addEventListener(
    "webglcontextlost",
    () => {
      cancelAnimationFrame(raf);
      // The static stage stays visible until a restored frame actually draws.
      canvas.classList.remove("is-ready");
    },
    { signal },
  );
  canvas.addEventListener("webglcontextrestored", refresh, { signal });
  motion.addEventListener(
    "change",
    () => {
      target.copy(pointer);
      refresh();
    },
    { signal },
  );
  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    refresh();
  });
  const dimensions = new ResizeObserver(resize);
  const appearance = new MutationObserver(theme);
  visibility.observe(canvas);
  dimensions.observe(host);
  if (stage) dimensions.observe(stage);
  appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  theme();
  resize();
  return () => {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(raf);
    events.abort();
    visibility.disconnect();
    dimensions.disconnect();
    appearance.disconnect();
    const resources = new Set<THREE.BufferGeometry | THREE.Material>();
    scene.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.Line) {
        resources.add(obj.geometry);
        resources.add(obj.material);
      }
    });
    for (const resource of resources) resource.dispose();
    scene.clear();
    renderer.dispose();
    renderer.forceContextLoss();
    field.remove();
  };
}
