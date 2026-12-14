import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";

// A drafting table seen in axonometric projection.
// Machines, footprints and both ends of every fibre share the same Z-up space.
const PITCH = 1.08;
const BEARING = -Math.PI / 4;
const MAX_DPR = 1.25;
const MAX_PIXELS = 2560 * 1440; // Bound the fixed backing store on large displays.
const AMBIENT_HZ = 30;
const FOLLOW_HZ = 60;
const DAMPING = 5; // Exponential decay per second, independent of display frequency.
const MAX_STEP = 0.1; // Resume gently after a suspended tab or long main-thread task.
const SETTLED_SQ = 1e-5; // Residual parallax falls below a pixel at desktop sizes.
const FRAME_SLACK_MS = 1; // Allow for refresh quantization near 60 Hz.

function makeField() {
  const field = new THREE.Group();
  const dark = { value: 0 };
  const time = { value: 0 };
  const screen = { value: new THREE.Vector2() };
  const plane = new THREE.PlaneGeometry();
  const extent = { value: 1 };
  const portrait = { value: 0 };
  const contentEdge = { value: -1 };
  let turn = 1;
  let drift = 0;

  // The lines, engraved registration crosses and pin lights use pixel distances
  // from the projected grid, so even the fine divisions stay quiet under motion.
  const ground = new THREE.Mesh(
    plane,
    new THREE.ShaderMaterial({
      uniforms: { dark, time, extent, portrait, contentEdge },
      transparent: true,
      depthWrite: false,
      vertexShader: /* glsl */ `
      uniform float extent;
      varying vec2 cell, screenPos;
      void main() {
        cell = position.xy * extent;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
        screenPos = gl_Position.xy;
      }`,
      fragmentShader: /* glsl */ `
      uniform float dark, time, portrait, contentEdge;
      varying vec2 cell, screenPos;
      void main() {
        vec2 stepSize = fwidth(cell);
        vec2 offset = fract(cell + .5) - .5;
        vec2 px = abs(offset) / stepSize;
        float edge = smoothstep(.32, 1.08, length(screenPos * vec2(1. - portrait * .28, .9)));
        edge *= mix(.19, 1., smoothstep(-.06,.05,abs(screenPos.x) - contentEdge));
        float axis = min(px.x, px.y);
        float line = 1. - smoothstep(.0, .72, axis);
        float tick = (1. - smoothstep(.1, 1.05, axis)) * (1. - smoothstep(2., 3.4, max(px.x, px.y)));
        float pin = length(offset / stepSize);
        vec2 index = floor(cell + .5);
        float seed = fract(dot(index, vec2(.31831, .75488)));
        float light = step(.92, seed) * (.68 + .32 * sin(time * 1.24 + dot(index, vec2(.9, .42))));
        float mark = .15 * tick + .24 * (1. - smoothstep(.15, 1.4, pin));
        float sparkle = light * (.84 * (1. - smoothstep(.5, 2.4, pin)) + .28 * exp(-.032 * pin * pin));
        float density = (.115 * line + mark + sparkle) * (.06 + .94 * edge);
        vec3 ink = mix(vec3(.34, .41, .48), vec3(.61, .74, .83), dark);
        // Grazing pools of light drift diagonally across the two outer banks.
        vec2 window = abs(screenPos) - vec2(.83, .48 + .15 * sin(time * .18));
        float bank = exp(-4. * dot(window, window)) * (.6 - .38 * screenPos.x * screenPos.y);
        float haze = bank * mix(.17, .22, dark);
        vec3 air = mix(vec3(.61,.71,.79), vec3(.35,.47,.60), dark);
        float markAlpha = min(1., density * mix(.90,.76,dark));
        float alpha = haze + markAlpha * (1. - haze);
        gl_FragColor = vec4(mix(air,ink,markAlpha/max(alpha,.001)), alpha);
      }`,
    }),
  );
  ground.renderOrder = -3;
  field.add(ground);

  // A contact shadow and a fine measuring dial directly below each machine.
  const dial = new THREE.ShaderMaterial({
    uniforms: { dark },
    transparent: true,
    depthWrite: false,
    vertexShader: /* glsl */ `
      varying vec2 xy;
      void main() {
        xy = position.xy * 4.;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }`,
    fragmentShader: /* glsl */ `
      uniform float dark;
      varying vec2 xy;
      void main() {
        float r = length(xy);
        float pixel = max(.001, fwidth(r));
        float circle = 1. - smoothstep(.0, pixel, abs(r - 1.15));
        float angle = atan(xy.y, xy.x);
        float ticks = smoothstep(.94, 1., cos(angle * 64.)) * (1. - smoothstep(.02, .025 + pixel, abs(r - 1.23)));
        float pad = max(abs(xy.x), abs(xy.y));
        float corners = smoothstep(.52, .54, min(abs(xy.x), abs(xy.y))) * (1. - smoothstep(.0, pixel, abs(pad - .74)));
        float shadow = exp(-2.8 * r * r) * mix(.21, .86, dark);
        float stroke = circle * .24 + ticks * .38 + corners * .7;
        vec3 ink = mix(vec3(.25,.34,.42), vec3(.71,.85,.96), dark);
        gl_FragColor = vec4(mix(vec3(.04,.07,.1), ink, smoothstep(.0,.22,stroke)), shadow + stroke);
      }`,
  });

  // Brushed ceramic caps over smoked metal blades. Edge reflections track the
  // camera without loading an environment texture or a separate lighting pass.
  function finish(part: "BLADE" | "CAP" | "DISPLAY" | "KEYBOARD") {
    return new THREE.ShaderMaterial({
      defines: { [part]: 1 },
      uniforms: { dark, time },
      vertexShader: /* glsl */ `
        varying vec3 normalView, local, face;
        void main() {
          normalView = normalMatrix * normal;
          local = position;
          face = normal;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
        }`,
      fragmentShader: /* glsl */ `
        varying vec3 normalView, local, face;
        uniform float dark, time;
        float segment(vec2 p, vec2 a, vec2 b) {
          vec2 ab = b - a;
          return length(p - a - ab * clamp(dot(p-a, ab) / dot(ab, ab), 0., 1.));
        }
        void main() {
          vec3 n = normalize(normalView);
          vec3 ray = reflect(vec3(0., 0., -1.), n);
          float bevel = pow(1. - clamp(n.z, 0., 1.), 3.);
          float strip = 1. - smoothstep(.03, .38, abs(ray.x + .35 * ray.y - local.x * .55));
          float key = .37 + .36 * n.y - .23 * n.x + .16 * local.y - .14 * local.x;
          float silver = mix(.61 + .35 * key, .055 + .31 * key, dark);
          float core = mix(.22 + .33 * key, .035 + .13 * key, dark);
          #ifdef BLADE
            float value = core + strip * .075 + bevel * .42;
          #else
            float value = silver + strip * .1 + bevel * .42;
          #endif
          vec3 color = vec3(value) * vec3(.975, 1., 1.035);
          #ifdef BLADE
            float slot = 1. - smoothstep(.1,.37,abs(fract(local.x * 16. + .5) - .5));
            if (face.y < -.98 && abs(local.x) < .36 && abs(local.z) < .045) color *= 1. - slot * .45;
            float led = length(vec2(local.y + .28, local.z));
            if (face.x > .98) color += vec3(.54,.86,1.) * (.80 + .2 * sin(time * 2.)) * (1. - smoothstep(.01,.029,led));
          #endif
          float pixel = fwidth(local.y);
          if (face.z > .99) {
            vec2 p = local.xy;
          #ifdef CAP
            float chevron = segment(vec2(p.x, abs(p.y)), vec2(-.18,.105), vec2(-.06,0.));
            float cursor = segment(p, vec2(.012,-.109), vec2(.166,-.109));
            float stamp = 1. - smoothstep(.016,.016 + pixel,min(chevron,cursor));
            color = mix(color, mix(vec3(.31,.35,.39), vec3(.83,.90,.96), dark), stamp);
          #endif
          #ifdef KEYBOARD
            vec2 keys = abs(fract((p + vec2(.42,.05)) * vec2(15.5,11.)) - .5);
            if (abs(p.x) < .42 && p.y > -.05 && p.y < .401) color *= .32 + .55 * smoothstep(.29,.46,max(keys.x,keys.y));
            if (abs(p.x) < .15 && abs(p.y + .263) < .126) color *= .84;
          #endif
          #ifdef DISPLAY
            if (max(abs(p.x), abs(p.y)) < .462) {
              color = vec3(.068,.082,.1) + .11 * value + .06 * p.y;
              float row = (.25 - p.y) * 9.;
              float len = .035 + .27 * sin(2. + floor(row + .5) * 2.4);
              if (p.x > -.35 && p.x < len && row > -.45 && row < 4.45) {
                float bar = 1. - smoothstep(.07, .07 + pixel * 9., abs(fract(row+.5)-.5));
                color += bar * (row < .5 ? vec3(.44,.76,.94) : vec3(.46));
              }
              if (abs(p.y + .384) < .009 && abs(p.x) < .15) color += .42;
            }
          #endif
          }
          gl_FragColor = vec4(color, 1.);
        }`,
    });
  }
  const ceramic = finish("CAP"),
    graphite = finish("BLADE"),
    display = finish("DISPLAY");
  const blade = new RoundedBoxGeometry(1, 1, 0.18, 2, 0.035);
  const lid = new RoundedBoxGeometry(1, 1, 0.09, 2, 0.03);
  function machine(x: number, y: number, size: number, body: THREE.Group) {
    const base = new THREE.Group();
    field.add(base);
    const gauge = new THREE.Mesh(plane, dial);
    gauge.scale.setScalar(4);
    gauge.renderOrder = -2;
    base.add(gauge);
    base.add(body);
    return { x, y, size, base, body };
  }
  function server(count: number) {
    const body = new THREE.Group();
    for (let i = 0; i < count; i++) {
      const part = new THREE.Mesh(blade, graphite);
      part.position.z = i * 0.24;
      body.add(part);
    }
    const top = new THREE.Mesh(lid, ceramic);
    top.position.z = count * 0.24 - 0.055;
    body.add(top);
    return body;
  }
  function viewer(kind: "phone" | "laptop") {
    const body = new THREE.Group();
    const panel = new THREE.Mesh(lid, display);
    body.add(panel);
    if (kind === "phone") {
      body.rotation.z = 1.29;
      panel.scale.set(0.74, 1.43, 0.94);
      panel.rotation.x = 1.24;
      panel.position.z = 0.58;
    } else {
      const deck = new THREE.Mesh(lid, finish("KEYBOARD"));
      deck.scale.set(1.5, 0.94, 0.72);
      body.add(deck);
      body.rotation.z = 0.18;
      panel.scale.set(1.5, 0.95, 0.52);
      panel.rotation.x = 1.32;
      panel.position.set(0, 0.57, 0.49);
    }
    return body;
  }
  const machines = [
    machine(0.115, 0.41, 1.13, server(2)),
    machine(0.865, 0.344, 0.83, viewer("laptop")),
    machine(0.815, 0.849, 1.26, server(3)),
    machine(0.174, 0.89, 0.71, viewer("phone")),
  ];

  // A ribbon follows a raised cable. Extrude across its projected tangent in
  // CSS pixels, keeping the hairline and travelling light the same width at any DPR.
  const ribbon = new THREE.PlaneGeometry(1, 1, 96, 1);
  const links: { bend: THREE.Vector3; sideways: number; lift: number }[] = [];
  function connect(from: number, to: number, sideways: number, lift: number) {
    const a = machines[from].base.position,
      b = machines[to].base.position;
    const bend = new THREE.Vector3();
    const phase = { value: links.length * 0.382 };
    links.push({ bend, sideways, lift });
    const fibre = new THREE.Mesh(
      ribbon,
      new THREE.ShaderMaterial({
        uniforms: {
          a: { value: a },
          b: { value: b },
          bend: { value: bend },
          screen,
          dark,
          time,
          phase,
          portrait,
          contentEdge,
        },
        transparent: true,
        depthWrite: false,
        vertexShader: /* glsl */ `
        uniform vec3 a, b, bend;
        uniform vec2 screen;
        varying vec2 along, screenPos;
        varying float span;
        void main() {
          float t = uv.x;
          mat4 vp = projectionMatrix * modelViewMatrix;
          vec3 p = mix(a, b, t) + bend * (4. * t * (1. - t));
          vec3 tangent = b - a + bend * (4. - 8. * t);
          vec2 direction = normalize((vp * vec4(tangent, 0.)).xy * screen);
          along = vec2(t, position.y * 42.);
          span = length((vp * vec4(b - a, 0.)).xy * screen) * .5;
          gl_Position = vp * vec4(p, 1.);
          gl_Position.xy += vec2(-direction.y, direction.x) * along.y * 2. / screen;
          screenPos = gl_Position.xy;
        }`,
        fragmentShader: /* glsl */ `
        uniform float dark, time, phase, portrait, contentEdge;
        varying vec2 along, screenPos;
        varying float span;
        void main() {
          float t = along.x, y = abs(along.y);
          float distanceToPulse = (fract(time * .14 + phase) - t) * span;
          float taper = sin(t * 3.141593);
          float edges = smoothstep(.26, .94, length(screenPos * vec2(1. - portrait * .58, 1.)));
          float margin = smoothstep(-.02,.05,abs(screenPos.x) - contentEdge);
          edges *= mix(.10, 1., max(margin, smoothstep(.64, 1., screenPos.y)));
          float filament = 1. - smoothstep(.02, .94, y);
          float strands = 1. - smoothstep(0., .78, abs(y - 14. * taper));
          float trail = smoothstep(-2., 1., distanceToPulse) * (1. - smoothstep(0., min(96.,span * .18), distanceToPulse));
          float head = length(vec2(distanceToPulse * .72, y));
          float spark = 1. - smoothstep(.9, 2.4, head);
          float halo = exp(-.014 * head * head) + trail * exp(-.06 * y * y) * .6;
          float alpha = (.46 + .54 * trail) * filament + .18 * strands * taper + spark + .37 * halo;
          vec3 wire = mix(vec3(.32,.39,.46), vec3(.64,.76,.85), dark);
          vec3 glow = mix(vec3(.09,.45,.62), vec3(.77,.94,1.), dark);
          gl_FragColor = vec4(mix(wire, glow, min(1.,spark + halo + trail)), min(1.,alpha) * (.12 + .88 * edges));
        }`,
      }),
    );
    fibre.renderOrder = -1;
    field.add(fibre);
  }
  connect(0, 1, -0.04, 0.24);
  connect(1, 2, 0.085, 0.07);
  connect(2, 3, 0.05, 0.105);
  connect(3, 0, -0.106, 0.05);

  // Unproject viewport anchors onto the neutral drafting plane. Only a resize
  // changes the layout. Pointer and scroll move the whole physical assembly.
  function floor(p: THREE.Vector3, x: number, y: number) {
    const depth = y / Math.cos(PITCH);
    p.set((x - depth) * Math.SQRT1_2, (x + depth) * Math.SQRT1_2, 0);
  }
  return {
    field,
    dark,
    layout(camera: THREE.OrthographicCamera, width: number, height: number, margin: number) {
      screen.value.set(width, height);
      const tall = THREE.MathUtils.smoothstep(height / width, 0.8, 1.6);
      portrait.value = tall;
      const unit = Math.min(width / (14 - 2 * tall), height / 9);
      const w = width / unit,
        h = height / unit;
      // Fit each silhouette inside the free space beside the reading column.
      // The widest projected plate takes about 1.8 units. Reserve the rest of
      // the gutter for the extra travel from camera rotation and translation.
      const gutter = margin / unit;
      contentEdge.value = 1 - (2 * margin) / width;
      turn = Math.min(1 - 0.75 * tall, (0.67 * width) / height, (2.15 * height) / width, (0.64 * gutter) / h);
      drift = Math.min(0.16, 0.055 * gutter);
      const radius = Math.hypot(w, h) / Math.cos(PITCH);
      camera.left = -w / 2;
      camera.right = w / 2;
      camera.bottom = -h / 2;
      camera.top = h / 2;
      camera.position.z = radius;
      camera.far = 2 * radius;
      camera.updateProjectionMatrix();
      ground.scale.setScalar(radius * 1.5);
      extent.value = ground.scale.x * (1 - 0.39 * tall);
      for (const { x, y, size, base } of machines) {
        const column = (x - 0.5) * (1 - 0.08 * tall) * w;
        const anchor = Math.sign(column) * Math.max(Math.abs(column), (w - gutter) / 2);
        const row = y < 0.5 ? y * (1 - 0.38 * tall) : y;
        base.scale.setScalar(Math.min(size, 0.39 * gutter));
        floor(base.position, anchor, (0.5 - row) * h);
      }
      for (const { bend, sideways, lift } of links) {
        floor(bend, THREE.MathUtils.clamp(sideways * w, -0.28 * gutter, 0.28 * gutter), 0);
        bend.z = (lift * h * (1 - 0.52 * tall)) / Math.sin(PITCH);
      }
    },
    pose(t: number, x: number, y: number, depth: number) {
      time.value = t;
      const yaw = (x * 0.032 + depth * 0.082) * turn;
      field.rotation.set(-PITCH + y * 0.025 + depth * 0.06, x * 0.028 * turn, BEARING + yaw);
      field.position.y = -y * 0.1 + depth * 0.35;
      field.position.x = -x * drift;
      for (const [i, { body }] of machines.entries()) body.position.z = 0.29 + 0.07 * Math.sin(0.68 * t + i * 1.7);
    },
  };
}

function mount(host: HTMLElement) {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText = "position:fixed;inset:0;width:100%;height:100%;display:block;pointer-events:none";
  let renderer: THREE.WebGLRenderer;
  try {
    const context = canvas.getContext("webgl2", { alpha: true, antialias: true, powerPreference: "low-power" });
    if (!context) return;
    renderer = new THREE.WebGLRenderer({ canvas, context });
  } catch {
    // Context creation can throw when disabled by browser policy.
    return;
  }
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera();
  const view = makeField();
  scene.add(view.field);
  host.appendChild(canvas);

  // Share each mesh resource within a context generation. Release the old
  // bindings while the context is lost, before the renderer uploads them again.
  const resources = new Set<THREE.BufferGeometry | THREE.Material>();
  scene.traverse((object) => {
    if (object instanceof THREE.Mesh) {
      resources.add(object.geometry);
      resources.add(object.material);
    }
  });
  function releaseBindings() {
    for (const resource of resources) resource.dispose();
  }

  // Keep layout reads out of pointer, scroll and render callbacks. Z is the
  // fraction of the document traversed, independent of its language or height.
  const target = new THREE.Vector3(),
    position = new THREE.Vector3();
  const wrap = document.querySelector<HTMLElement>("main .wrap");
  let width = 0,
    height = 0,
    range = 0;
  let raf = 0,
    last = 0,
    seconds = 0;
  let disposed = false;
  function draw(now: number) {
    raf = 0;
    if (disposed || document.hidden || !width || !height || renderer.getContext().isContextLost()) return;
    const active = position.distanceToSquared(target) > SETTLED_SQ;
    const elapsed = last ? now - last : 0;
    if (!last || elapsed >= 1000 / (active ? FOLLOW_HZ : AMBIENT_HZ) - FRAME_SLACK_MS) {
      last = now;
      const dt = Math.min(MAX_STEP, elapsed / 1000);
      seconds += dt;
      position.lerp(target, 1 - Math.exp(-DAMPING * dt));
      view.pose(seconds, position.x, position.y, position.z);
      renderer.render(scene, camera);
      if (!canvas.classList.contains("is-ready")) canvas.classList.add("is-ready");
    }
    raf = requestAnimationFrame(draw);
  }
  function refresh() {
    cancelAnimationFrame(raf);
    last = 0;
    if (!disposed && !document.hidden && width && height && !renderer.getContext().isContextLost())
      raf = requestAnimationFrame(draw);
  }
  function scroll() {
    target.z = range > 0 ? THREE.MathUtils.clamp(window.scrollY / range, 0, 1) : 0;
  }
  function measureScroll() {
    range = document.documentElement.scrollHeight - height;
    scroll();
  }
  function resize() {
    if (disposed) return;
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    measureScroll();
    if (width && height) {
      const dpr = Math.min(devicePixelRatio, MAX_DPR, Math.sqrt(MAX_PIXELS / (width * height)));
      if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
        renderer.setDrawingBufferSize(width, height, dpr);
      }
      let margin = width;
      if (wrap?.clientWidth) {
        const box = wrap.getBoundingClientRect();
        const style = getComputedStyle(wrap);
        const left = box.left + parseFloat(style.paddingLeft);
        const right = width - box.right + parseFloat(style.paddingRight);
        // A full-bleed container gives no column to frame. Keep the free layout.
        if (left > 0 && right > 0) margin = Math.min(left, right);
      }
      view.layout(camera, width, height, margin);
    }
    refresh();
  }
  function theme() {
    view.dark.value = Number(document.documentElement.dataset.theme === "dark");
    refresh();
  }
  const events = new AbortController();
  const { signal } = events;
  function center() {
    target.x = target.y = 0;
  }
  window.addEventListener(
    "pointermove",
    (e) => {
      if (e.pointerType === "touch" || !width || !height) return;
      target.x = THREE.MathUtils.clamp((e.clientX / width) * 2 - 1, -1, 1);
      target.y = THREE.MathUtils.clamp(1 - (e.clientY / height) * 2, -1, 1);
    },
    { signal, passive: true },
  );
  document.documentElement.addEventListener("pointerleave", center, { signal });
  window.addEventListener("blur", center, { signal });
  window.addEventListener("scroll", scroll, { signal, passive: true });
  window.addEventListener("resize", resize, { signal });
  document.addEventListener("visibilitychange", refresh, { signal });
  canvas.addEventListener(
    "webglcontextlost",
    (event) => {
      event.preventDefault();
      cancelAnimationFrame(raf);
      canvas.classList.remove("is-ready");
      releaseBindings();
    },
    { signal },
  );
  canvas.addEventListener("webglcontextrestored", resize, { signal });
  const dimensions = new ResizeObserver((entries) => {
    if (entries.some((entry) => entry.target === canvas || entry.target === wrap)) resize();
    else measureScroll();
  });
  const appearance = new MutationObserver(theme);
  dimensions.observe(canvas);
  dimensions.observe(document.body);
  if (wrap) dimensions.observe(wrap);
  appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  theme();
  resize();
  position.copy(target);
  return () => {
    disposed = true;
    cancelAnimationFrame(raf);
    events.abort();
    dimensions.disconnect();
    appearance.disconnect();
    releaseBindings();
    renderer.dispose();
    if (!renderer.getContext().isContextLost()) renderer.forceContextLoss();
    canvas.remove();
  };
}

// The page's static gradient remains available during context loss, on devices
// without WebGL and whenever reduced motion is enabled, even after first paint.
const mounts = new WeakMap<HTMLElement, () => void>();
export function startHero3D(host: HTMLElement): () => void {
  mounts.get(host)?.();
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let dispose: (() => void) | undefined;
  let pending = 0;
  function sync() {
    cancelAnimationFrame(pending);
    dispose?.();
    dispose = undefined;
    // Fast remounts can supersede a pending load before its first visible frame.
    if (!motion.matches)
      pending = requestAnimationFrame(() => {
        dispose = mount(host);
      });
  }
  function stop() {
    if (mounts.get(host) !== stop) return;
    mounts.delete(host);
    motion.removeEventListener("change", sync);
    cancelAnimationFrame(pending);
    dispose?.();
    dispose = undefined;
  }
  sync();
  motion.addEventListener("change", sync);
  mounts.set(host, stop);
  return stop;
}
