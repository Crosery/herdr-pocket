import * as THREE from "three";

const MAX_DPR = 1.25;
const MAX_PIXELS = 2560 * 1440; // Cap the fixed backing store, including on ultra-wide displays.
const AMBIENT_HZ = 30;
const FOLLOW_HZ = 60;
// Allow a quarter of one interactive frame for timestamp jitter. Keep this
// below half a frame so a 120 Hz display can't submit two adjacent ticks.
const FRAME_TOLERANCE_MS = 1000 / FOLLOW_HZ / 4;
const DAMPING = 6; // Exponential decay per second, independent of display frequency.
const MAX_STEP = 0.1; // Resume gently after a suspended tab or long main-thread task.
const SETTLED_SQ = 1e-5; // Subpixel residual parallax at normal desktop sizes.

// Order follows the four chapters of the live workbench. Depth is measured
// from the page towards the eye as a fraction of the neutral eye distance.
const PANELS = [
  { name: "workbench", side: -1, row: 0.31, depth: 0.21, tilt: 0.11, height: 176 },
  { name: "orbit", side: 1, row: 0.386, depth: 0.17, tilt: -0.13, height: 240 },
  { name: "browser", side: 1, row: 0.773, depth: 0.23, tilt: -0.09, height: 176 },
  { name: "telemetry", side: -1, row: 0.683, depth: 0.19, tilt: 0.12, height: 176 },
] as const;
type Panel = (typeof PANELS)[number];
const PLATE_WIDTH = 240;
const FOREGROUND = 0.51;

// Print the fine, stationary line work once. The backing, moving ink and
// highlights stay on the GPU. No per-frame texture uploads, fonts or images.
function printPlate({ name, height }: Panel) {
  const sheet = document.createElement("canvas");
  sheet.width = PLATE_WIDTH * 2;
  sheet.height = height * 2;
  const context = sheet.getContext("2d");
  if (!context) throw new Error("Canvas drawing unavailable");
  const pen = context;
  pen.scale(2, 2);
  pen.lineCap = pen.lineJoin = "round";
  const ink = "#181a20";
  const steel = "#596673";
  const grey = "#99a0a5";
  const white = "#faf9f5";
  function path(d: string, width = 2, color = ink, fill?: string) {
    const shape = new Path2D(d);
    if (fill) {
      pen.fillStyle = fill;
      pen.fill(shape);
    }
    if (width) {
      pen.strokeStyle = color;
      pen.lineWidth = width;
      pen.stroke(shape);
    }
  }
  function line(x: number, y: number, end: number, thickness = 3, color = steel) {
    path(`M${x} ${y} H${end}`, thickness, color);
  }
  function arc(x: number, y: number, r: number, width: number, color: string, from = 0, to = Math.PI * 2) {
    pen.beginPath();
    pen.strokeStyle = color;
    pen.lineWidth = width;
    pen.arc(x, y, r, from, to);
    pen.stroke();
  }
  function dial(x: number, y: number, radius: number, steps: number, sweep: number) {
    pen.save();
    pen.translate(x, y);
    for (let i = 0; i <= steps; i++) {
      const angle = (i / steps - 0.5) * sweep;
      const major = i % 5 === 0;
      pen.save();
      pen.rotate(angle);
      path(`M0 ${-radius}v${major ? 10 : 5}`, major ? 2.8 : 1.4, major ? ink : steel);
      pen.restore();
    }
    pen.restore();
  }
  if (name === "orbit") {
    // A clock inside the schedule ring. The outer sectors are appointment
    // blocks. The orbiting marker and the fine seconds hand share a bearing.
    arc(120, 120, 105, 1.3, steel);
    dial(120, 120, 99, 60, Math.PI * 2);
    arc(120, 120, 82, 2, grey);
    arc(120, 120, 73, 5, ink, 3.5, 4.7);
    arc(120, 120, 73, 5, steel, 5.1, 5.8);
    arc(120, 120, 73, 5, steel, 0.1, 1.35);
    arc(120, 120, 58, 1.6, steel);
    for (let i = 0; i < 12; i++) {
      pen.save();
      pen.translate(120, 120);
      pen.rotate((i * Math.PI) / 6);
      path(i % 3 === 0 ? "M0 -53v8" : "M0 -53v3", i % 3 === 0 ? 3.8 : 2.2);
      pen.restore();
    }
    path("M94 105L120 120", 6.5);
    path("M120 120L151 94", 4.4);
    arc(120, 120, 4.7, 4.5, ink);
    arc(120, 120, 1.5, 2.7, white);
  } else {
    // Window chrome, cut marks and a split indicator shared by the three panes.
    path("M9 37H231M194 19v9h13v-9zM200 19v9M215 19l7 8m0-8-7 8", 1.9, steel);
    for (let i = 0; i < 3; i++) arc(22 + 11 * i, 24, 1.7, 2.8, i ? steel : ink);
    if (name === "workbench") {
      path("M75 37V166M75 104H231M158 37V104", 1.8, steel);
      path("M88 52l10 8-10 8m16 0h12M169 53l8 6-8 6m14 0h9", 3.8);
      line(62, 24, 122, 4, ink);
      for (const y of [54, 106]) {
        path(`M19 ${y}v-6h9l4 4h9v12H19z`, 2.4, ink, "#e5e7e6");
        line(48, y + 4, 62);
        path(`M26 ${y + 17}v22h7m-7-12h7`, 1.7, grey);
        line(41, y + 27, 57, 3.5);
        line(41, y + 39, 63, 3, grey);
      }
      line(88, 80, 135);
      line(88, 90, 114, 3, grey);
      line(169, 80, 217);
      line(169, 90, 190, 3, grey);
      path("M90 119l6 5-6 5", 3.4);
    } else if (name === "browser") {
      path("M54 36l5-15q1-4 6-4h58q5 0 7 5l4 14m11-12h13m-6-6v12", 2.6);
      line(72, 27, 108, 3, ink);
      path("M26 49l-6 6 6 6m10-12 6 6-6 6M11 71H229", 2, steel);
      line(64, 55, 216, 14, "#dce0df");
      line(73, 55, 140, 2.6, steel);
      // A tiny ink landscape inside the viewport and a live pointer above it.
      path("M20 85h99v67H20z", 1.6, steel);
      arc(91, 104, 8, 4, steel);
      path("M21 141l22-22 8 6 17-24 43 49H21Z", 2.2, ink, "#d9dde0");
      path("M21 148l21-25 10 10 17-28-6 24 8-3-15 24H21Z", 0, ink, steel);
      path("M58 118l9-15 14 15-11-5-5 7-1-5Z", 1, ink, white);
      line(135, 89, 207, 5, ink);
      line(135, 103, 216, 3);
      line(135, 113, 193, 3, grey);
      line(142, 142, 185, 16, ink);
      line(146, 142, 178, 2, white);
    } else {
      line(61, 24, 117, 4, ink);
      dial(69, 99, 44, 30, Math.PI * 1.5);
      arc(69, 99, 50, 1.5, steel, Math.PI * 0.75, Math.PI * 2.25);
      arc(69, 99, 29, 6, grey, Math.PI * 0.75, Math.PI * 2.25);
      arc(69, 99, 29, 6, ink, Math.PI * 0.75, Math.PI * 1.59);
      line(54, 138, 84, 4, ink);
      line(48, 148, 90, 2, grey);
      path("M128 48V155M140 68H219M140 92H219M140 116H219M140 140H219", 1.6, grey);
      line(140, 54, 163, 3, ink);
      line(195, 54, 219, 2.5);
    }
  }
  return new THREE.CanvasTexture(sheet);
}

// Every layer uses the same measured reading boundary, including transparent
// fragments between the moving objects. Nothing is painted over the copy.
const ink = /* glsl */ `
  uniform float time, margin;
  uniform vec2 bufferSize;
  const vec3 graphite = vec3(.094, .102, .125);
  const vec3 slate = vec3(.31, .36, .42);
  const vec3 paper = vec3(.980, .976, .961);
  float bank() {
    float u = gl_FragCoord.x / bufferSize.x;
    return 1. - smoothstep(.86 * margin, margin, min(u, 1. - u));
  }
  float stroke(float d, float w, float px) {
    return 1. - smoothstep(w - .55 * px, w + .55 * px, abs(d));
  }
`;
const flatVertex = /* glsl */ `
  varying vec2 coord;
  void main() {
    coord = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
  }
`;

// Two physical surfaces per print. A thin second edge and hatch sit behind
// the frosted face, visibly separating as the eye moves past the glass.
const plateFragment = /* glsl */ `
  ${ink}
  varying vec2 coord;
  uniform vec2 plate;
  uniform float focus;
  uniform sampler2D drawing;
  void main() {
    vec2 p = vec2(coord.x, 1. - coord.y) * plate;
    vec2 q = p - .5 * plate;
    float px = max(.4, length(vec2(dFdx(p.x),dFdy(p.x))));
    #ifdef ORBIT
      float d = length(q) - 111.;
    #else
      vec2 box = abs(q) - .5 * plate + 15.;
      float d = length(max(box,0.)) + min(max(box.x,box.y),0.) - 7.;
    #endif
    float hull = 1. - smoothstep(-.5*px,.5*px,d);
    float rim = stroke(d, max(1.05, .42*px), px);
    #ifdef BACK
      float hatch = stroke(fract((p.x + p.y) * .13) - .5, .095, min(.5, px*.14));
      gl_FragColor = vec4(slate, (.17 * hull + .15 * hatch * hull + .39 * rim) * bank());
    #else
      vec4 art = texture2D(drawing, coord);
      float glass = .78 + focus * .13;
      float sheen = 1. - smoothstep(.02,.27,abs(coord.x - coord.y * .32 - .32 - .5 * sin(time * .45)));
      vec3 surface = mix(paper, vec3(1.), .1 + sheen * .78);
      float a = hull * glass + (1. - glass) * art.a;
      vec3 color = mix(surface, art.rgb, min(1., art.a / max(a, .001)));
      float moving = 0.;
      #ifdef WORKBENCH
        // The command and its two output rows stream in order.
        float row = floor((p.y - 118.) / 13.);
        if (row >= 0. && row < 3.) {
          float left = row < 1. ? 106. : 90.;
          float pen = clamp(fract(time * .19) * 3.8 - row, 0., 1.);
          float end = left + pen * (row > 1. ? 81. : 108.);
          float y = abs(p.y - 124. - row * 13.);
          float gap = step(3., mod(p.x + 12.*row, 30.));
          moving = step(left,p.x) * step(p.x,end) * stroke(y,1.9,px) * (.48 + .52 * gap);
          if (pen > 0. && pen < 1.) moving = max(moving, stroke(p.x-end,2.,px)*step(y,5.));
        }
      #elif defined(ORBIT)
        vec2 arm = vec2(cos(time * .48), sin(time * .48));
        float station = length(q - 82.*arm);
        float hand = length(q - arm*clamp(dot(q,arm), 6., 52.));
        moving = stroke(station, 6., px) + stroke(length(q + 105.*arm), 3.6, px) + .78*stroke(hand, 1., px);
        moving = max(moving, stroke(length(q) - 64., 1., px) * smoothstep(50., 63., dot(q,arm)));
      #elif defined(BROWSER)
        vec2 cursor = vec2(124. + 45.*sin(time*.82), 107. + 20.*sin(time*1.64+.65));
        vec2 b = p - cursor;
        float arrow = max(max(-b.x+.13*b.y, .65*b.x-b.y), min(b.x+1.3*b.y-42., 1.3*b.x+b.y-43.));
        float tail = max(abs(b.x-.57*b.y)-3.2, abs(b.y-23.)-9.);
        float pointer = min(arrow,tail);
        color = mix(color, paper, 1.-smoothstep(2.,2.+px,pointer));
        moving = 1. - smoothstep(-.5*px,.5*px,pointer);
        float click = fract(time*.41);
        moving += stroke(length(b)-click*21., 1.25,px)*(1.-click);
      #elif defined(TELEMETRY)
        vec2 v = p - vec2(69.,99.);
        float angle = .43 + .65 * sin(time*1.06) + .21*cos(time*2.53);
        vec2 hand = vec2(sin(angle), -cos(angle));
        moving = stroke(length(v - hand*clamp(dot(v,hand),0.,36.)), 2.1, px);
        moving = max(moving, stroke(length(v),6.,px));
        float x = p.x - 140.;
        if (x >= 0. && x <= 80.) {
          float phase = x*.125 - time*1.6;
          float wave = 91. - 12.*sin(phase) - 6.*sin(phase*2.12);
          float bar = abs(mod(x,8.)-4.);
          float peak = 134. - 10.*sin(floor(x/8.) + time*2.);
          moving = max(stroke(p.y-wave,2.1,px*1.4), stroke(bar,2.4,px)*step(peak,p.y)*step(p.y,151.));
        }
      #endif
      color = mix(color, graphite, max(rim,clamp(moving,0.,1.)));
      gl_FragColor = vec4(color, max(a,rim*.86) * (.78 + .22*focus) * bank());
    #endif
  }
`;

// The two side elevations recede behind the page; rails at equal world
// intervals run to the moving vanishing point. Fog dissolves their far ends.
const elevationFragment = /* glsl */ `
  ${ink}
  varying vec2 coord;
  uniform vec2 divisions;
  void main() {
    vec2 rail = coord * divisions;
    vec2 cell = fract(rail + .5) - .5;
    vec2 px = abs(cell) / max(fwidth(rail), vec2(.0001));
    float horizontal = 1. - smoothstep(.05,.94,px.y);
    float vertical = 1. - smoothstep(.0,.82,px.x);
    float major = 1. - step(.5, mod(floor(rail.y+.5), 4.));
    float pair = 1. - smoothstep(0., .9, abs(px.y - 4.));
    float ticks = stroke(fract(rail.x * 8.)-.5, .065, .08) * (1.-smoothstep(1.,4.,px.y));
    float joint = (1. - smoothstep(.2, 1., min(px.x,px.y))) * (1. - smoothstep(2., 4., max(px.x,px.y)));
    float line = horizontal * mix(.093,.24,major) + vertical*.095 + .11*pair*major + .24*joint + .17*ticks;
    float edge = abs(gl_FragCoord.x / bufferSize.x - .5);
    float fade = smoothstep(.5 - margin,.5 - .4*margin,edge) * smoothstep(.15,.86,coord.x);
    gl_FragColor = vec4(slate, line * fade * bank());
  }
`;

// Raised quadratic rails. Extruding in projected pixels keeps their nibs
// hairline thin at both ends of a curve and on different pixel densities.
const fibreVertex = /* glsl */ `
  uniform vec3 startPoint, endPoint, bow;
  uniform vec2 viewport;
  varying vec2 along;
  void main() {
    float t = uv.x;
    vec3 p = mix(startPoint,endPoint,t) + bow*(4.*t*(1.-t));
    vec3 tangent = endPoint - startPoint + bow*(4.-8.*t);
    mat4 vp = projectionMatrix * modelViewMatrix;
    vec4 clip = vp * vec4(p,1.);
    vec4 slope = vp * vec4(tangent,0.);
    vec2 dir = normalize((slope.xy * clip.w - clip.xy * slope.w) * viewport);
    along = vec2(t,position.y*30.);
    clip.xy += vec2(-dir.y,dir.x) * along.y * clip.w * 2. / viewport;
    gl_Position = clip;
  }
`;
const fibreFragment = /* glsl */ `
  ${ink}
  varying vec2 along;
  uniform float span, phase;
  void main() {
    float y = abs(along.y);
    float travel = (fract(time*.155+phase) - along.x)*span;
    float trail = smoothstep(-1.,1.,travel) * (1.-smoothstep(.0,70.,travel));
    float head = abs(travel)*.56+y;
    float pulse = 1.-smoothstep(1.5,3.1,head);
    float edge = 1.-smoothstep(.05,.96,y);
    float copy = stroke(y - 6.*sin(3.14159 * along.x),.24,1.);
    float glow = exp(-.012*(travel*travel + y*y));
    float a = edge*(.50 + .46*trail) + .19*copy + .84*glow + pulse;
    vec3 rgb = mix(slate, paper, min(1., glow*2. + .86*trail));
    gl_FragColor = vec4(mix(rgb,graphite,pulse), min(1.,a)*bank());
  }
`;

// A single instanced draw for prompt signs, lens registration and dust.
const marksFragment = /* glsl */ `
  ${ink}
  varying vec2 coord;
  varying float kind;
  float bar(vec2 p, vec2 size, float px) {
    return 1. - smoothstep(-px*.5,px*.5,max(abs(p.x)-size.x,abs(p.y)-size.y));
  }
  void main() {
    vec2 p = coord*2.-1.;
    float px = fwidth(p.x);
    float a;
    if (kind < .5) {
      float nib = abs(abs(p.y) + (p.x+.13)*.88);
      a = stroke(nib,.11,px)*step(-.75,p.x)*step(p.x,-.06);
      a = max(a, bar(p-vec2(.45,-.49),vec2(.31,.085),px))*.73;
    } else if (kind < 1.5) {
      a = max(bar(p,vec2(.96,.048),px),bar(p,vec2(.048,.96),px));
      a = (a + stroke(length(p)-.52, .032, px)*.64) * .55;
    } else {
      a = (1.-smoothstep(.18,.77,abs(p.x)+abs(p.y))) * (.34+.15*sin(time*1.5+kind));
    }
    gl_FragColor = vec4(graphite, a * bank());
  }
`;

function makeField(camera: THREE.PerspectiveCamera) {
  const field = new THREE.Group();
  const viewport = new THREE.Vector2();
  const bufferSize = new THREE.Vector2();
  const time = { value: 0 };
  const margin = { value: 0 };
  const plane = new THREE.PlaneGeometry();
  const resources = new Set<THREE.BufferGeometry | THREE.Material | THREE.Texture>([plane]);
  const shader = (
    fragmentShader: string,
    uniforms: Record<string, THREE.IUniform>,
    vertexShader = flatVertex,
    defines: Record<string, number> = {},
  ) => {
    const material = new THREE.ShaderMaterial({
      uniforms: { time, margin, bufferSize: { value: bufferSize }, ...uniforms },
      defines,
      vertexShader,
      fragmentShader,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });
    resources.add(material);
    return material;
  };
  const divisions = new THREE.Vector2();
  const elevation = shader(elevationFragment, { divisions: { value: divisions } });
  elevation.side = THREE.DoubleSide;
  elevation.forceSinglePass = true;
  const walls = [-1, 1].map((side) => {
    const wall = new THREE.Mesh(plane, elevation);
    wall.rotation.y = -Math.PI / 2;
    wall.renderOrder = -3;
    field.add(wall);
    return { side, wall };
  });
  const panels = PANELS.map((spec) => {
    const group = new THREE.Group();
    group.name = spec.name;
    const drawing = printPlate(spec);
    resources.add(drawing);
    const focus = { value: 0 };
    const uniforms = {
      drawing: { value: drawing },
      plate: { value: new THREE.Vector2(PLATE_WIDTH, spec.height) },
      focus,
    };
    const mode = { [spec.name.toUpperCase()]: 1 };
    const back = new THREE.Mesh(plane, shader(plateFragment, uniforms, flatVertex, { ...mode, BACK: 1 }));
    back.position.set(-spec.side * 0.006, -0.047, -0.052);
    back.renderOrder = -1;
    const face = new THREE.Mesh(plane, shader(plateFragment, uniforms, flatVertex, mode));
    group.add(back, face);
    field.add(group);
    return { group, spec, focus };
  });

  const strip = new THREE.PlaneGeometry(1, 1, 96, 1);
  resources.add(strip);
  const links = panels.map(({ group }, i) => {
    const next = panels[(i + 1) % panels.length].group;
    const bow = new THREE.Vector3();
    const span = { value: 1 };
    const mesh = new THREE.Mesh(
      strip,
      shader(
        fibreFragment,
        {
          startPoint: { value: group.position },
          endPoint: { value: next.position },
          bow: { value: bow },
          span,
          viewport: { value: viewport },
          phase: { value: i * 0.38 },
        },
        fibreVertex,
      ),
    );
    mesh.renderOrder = -2;
    mesh.frustumCulled = false; // Vertices follow the actual panels in the shader.
    field.add(mesh);
    return { bow, span };
  });

  const marks = [
    // Horizontal position within the gutter, viewport row, width and glyph.
    [-0.52, 0.49, 31, 0],
    [0.43, 0.575, 26, 0],
    [-0.29, 0.105, 20, 1],
    [-0.76, 0.91, 16, 1],
    [0.7, 0.89, 22, 1],
    [0.39, 0.166, 18, 1],
    ...Array.from({ length: 32 }, (_, i) => [
      (i % 2 ? 1 : -1) * (0.05 + 0.86 * ((i * 0.618) % 1)),
      (i * 0.413) % 1,
      4 + (i % 5),
      i + 2,
    ]),
  ];
  const points = plane.clone();
  points.setAttribute(
    "glyph",
    new THREE.InstancedBufferAttribute(new Float32Array(marks.map(([, , , glyph]) => glyph)), 1),
  );
  resources.add(points);
  const stamps = new THREE.InstancedMesh(
    points,
    shader(
      marksFragment,
      {},
      /* glsl */ `
    uniform float time;
    attribute float glyph;
    varying vec2 coord;
    varying float kind;
    void main(){
      kind = glyph;
      coord = uv;
      vec4 p = instanceMatrix * vec4(position,1.);
      p.y += 3. * sin(time*.54+float(gl_InstanceID)*2.);
      gl_Position = projectionMatrix * modelViewMatrix * p;
    }
  `,
    ),
    marks.length,
  );
  stamps.renderOrder = 1;
  stamps.frustumCulled = false;
  field.add(stamps);

  let focal = 1,
    gutter = 0,
    plateWidth = 0,
    rightWidth = 0,
    orbitRow = 0;
  return {
    field,
    bufferSize,
    releaseBindings() {
      stamps.dispose();
      for (const resource of resources) resource.dispose();
    },
    layout(width: number, height: number, space: number, badgeBottom = 0) {
      viewport.set(width, height);
      gutter = space;
      margin.value = gutter / width;
      // One world unit at z=0 is exactly one CSS pixel. Keep a comfortable
      // horizontal field of view on extremely wide and extremely tall screens.
      focal = Math.max(0.89 * width, 1.06 * height);
      camera.near = focal * 0.12;
      camera.far = focal * 4;
      divisions.set(28, Math.max(18, Math.round(height / 19)));
      for (const { side, wall } of walls) {
        wall.position.set(side * width * 0.53, 0, -1.04 * focal);
        wall.scale.set(2.52 * focal, height * 3.5, 1);
      }
      // Keep the outer 14% on either side free for the tilted extra edge and
      // eye travel. Height limits preserve the space between the two prints.
      plateWidth = Math.min(0.72 * gutter, height * 0.216, 244);
      // A status badge on the hero can project out of the column into the
      // right bank. Allow for its lower edge plus half the dial and eye travel.
      const top = Math.min(height * 0.49, badgeBottom);
      rightWidth = Math.min(plateWidth, (height - top) * 0.3);
      orbitRow = Math.max(PANELS[1].row, (top + rightWidth * 0.58) / height + 0.047);
      for (const [i, { bow, span }] of links.entries()) {
        const wall = i % 2 === 1;
        const direction = i < 2 ? 1 : -1;
        bow.set(
          wall ? direction * 0.052 * gutter : 0,
          wall ? 0 : direction * 0.13 * height,
          wall ? 0.024 * focal : -0.16 * focal,
        );
        span.value = wall ? 0.44 * height : width - gutter;
      }
      const matrix = new THREE.Matrix4();
      const scale = 1 - FOREGROUND;
      for (const [i, [x, row, size]] of marks.entries()) {
        const pixels = Math.min(size, gutter * 0.31) * scale;
        matrix.makeScale(pixels, pixels, 1);
        matrix.setPosition(
          ((Math.sign(x) * width) / 2 - x * gutter) * scale,
          (0.5 - row) * height * scale,
          FOREGROUND * focal,
        );
        stamps.setMatrixAt(i, matrix);
      }
      stamps.instanceMatrix.needsUpdate = true;
    },
    pose(t: number, x: number, y: number, depth: number, act: number, dt: number) {
      time.value = t;
      const { x: width, y: height } = viewport;
      // Off-axis projection through a stationary window. Moving the eye by e
      // shifts a point at z by -e*z/(distance-z). The printed page stays put.
      const eye = camera.position;
      const breathing = Math.sin(0.39 * t);
      const distance = focal * (1.04 - 0.08 * depth + 0.007 * breathing);
      eye.set(
        Math.min(0.28 * gutter, 0.072 * width) * (x + 0.08 * Math.sin(0.31 * t)),
        height * (0.105 * y + 0.175 * (0.34 - depth) + 0.012 * breathing),
        distance,
      );
      camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan((0.5 * height) / distance));
      camera.setViewOffset(width, height, -eye.x, eye.y, width, height);
      stamps.scale.x = (1 - (FOREGROUND * focal) / distance) / (1 - FOREGROUND);
      for (const [i, { group, spec, focus }] of panels.entries()) {
        focus.value = THREE.MathUtils.damp(focus.value, Number(act === i), DAMPING, dt);
        const wave = Math.sin(t * 0.54 + i * 1.83);
        const z = focal * (spec.depth + 0.046 * focus.value + 0.006 * wave);
        // Anchor the neutral projection to the live column as the eye travels
        // in Z. Do not cancel its lateral perspective shift or scale change.
        const anchor = spec.side * (width - gutter) * 0.5;
        const row = spec.name === "orbit" ? orbitRow : spec.row;
        group.position.set(anchor * (1 - z / distance), height * (0.5 - row + 0.009 * wave) * (1 - spec.depth), z);
        group.rotation.set(0.13 + 0.04 * y + 0.028 * wave, spec.side * 0.27 + 0.08 * x, spec.tilt + 0.018 * wave);
        const size = (spec.side === 1 ? rightWidth : plateWidth) * (1 - spec.depth);
        group.scale.set(size, (size * spec.height) / PLATE_WIDTH, size);
      }
    },
  };
}

function mount(host: HTMLElement) {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText = "position:fixed;inset:0;width:100%;height:100%;display:block;pointer-events:none";
  let renderer: THREE.WebGLRenderer;
  try {
    // The ink shaders already smooth edges analytically. The ordered, transparent
    // layers need neither a full-screen multisample resolve nor a depth buffer.
    const context = canvas.getContext("webgl2", { alpha: true, antialias: false, depth: false, powerPreference: "low-power" });
    if (!context) return;
    renderer = new THREE.WebGLRenderer({ canvas, context, depth: false });
  } catch {
    // Context creation can throw when disabled by browser policy.
    return;
  }
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  let view: ReturnType<typeof makeField>;
  try {
    view = makeField(camera);
  } catch {
    // Some privacy policies allow WebGL but block the 2D drawings.
    renderer.dispose();
    renderer.forceContextLoss();
    return;
  }
  scene.add(view.field);
  host.appendChild(canvas);

  // Keep layout reads out of pointer, scroll and render callbacks. Z is the
  // fraction of the document traversed, independent of its language or height.
  const target = new THREE.Vector3(),
    position = new THREE.Vector3();
  const wrap = document.querySelector<HTMLElement>("main .wrap");
  const badge = document.querySelector<HTMLElement>("#stage .h3d-float.is-right");
  let width = 0,
    height = 0,
    range = 0;
  let raf = 0,
    last = 0,
    phase = 0,
    seconds = 0;
  let disposed = false;
  let act = -1;
  function chapter() {
    const value = document.documentElement.dataset.scrollyAct;
    act = value ? Number(value) : -1;
  }
  function draw(now: number) {
    raf = 0;
    if (disposed || document.hidden || !width || !height || renderer.getContext().isContextLost()) return;
    const active = position.distanceToSquared(target) > SETTLED_SQ;
    const interval = 1000 / (active ? FOLLOW_HZ : AMBIENT_HZ);
    // Keep a phase target across refresh jitter. Measuring from each actual
    // callback dropped every slightly early WebKit frame for a whole refresh.
    const due = phase + interval;
    if (!last || now + FRAME_TOLERANCE_MS >= due) {
      const elapsed = last ? now - last : 0;
      phase = !last || now - due > interval / 2 ? now : due;
      last = now;
      const dt = Math.min(MAX_STEP, elapsed / 1000);
      seconds += dt;
      position.lerp(target, 1 - Math.exp(-DAMPING * dt));
      view.pose(seconds, position.x, position.y, position.z, act, dt);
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
      let margin = width * 0.18;
      if (wrap?.clientWidth) {
        const box = wrap.getBoundingClientRect();
        const style = getComputedStyle(wrap);
        const left = box.left + parseFloat(style.paddingLeft);
        const right = width - box.right + parseFloat(style.paddingRight);
        // A full-bleed container gives no column to frame. Keep the free layout.
        if (left > 0 && right > 0) margin = Math.min(left, right);
      }
      renderer.getDrawingBufferSize(view.bufferSize);
      const bounds = badge?.getBoundingClientRect();
      const badgeBottom = bounds && bounds.right > width - margin ? bounds.bottom + window.scrollY : 0;
      view.layout(width, height, margin, badgeBottom);
    }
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
      view.releaseBindings();
    },
    { signal },
  );
  canvas.addEventListener("webglcontextrestored", resize, { signal });
  const dimensions = new ResizeObserver((entries) => {
    if (entries.some((entry) => entry.target === canvas || entry.target === wrap || entry.target === badge)) resize();
    else measureScroll();
  });
  const chapters = new MutationObserver(chapter);
  dimensions.observe(canvas);
  dimensions.observe(document.body);
  if (wrap) dimensions.observe(wrap);
  if (badge) dimensions.observe(badge);
  chapters.observe(document.documentElement, { attributes: true, attributeFilter: ["data-scrolly-act"] });
  chapter();
  resize();
  position.copy(target);
  return () => {
    disposed = true;
    cancelAnimationFrame(raf);
    events.abort();
    dimensions.disconnect();
    chapters.disconnect();
    view.releaseBindings();
    renderer.dispose();
    if (!renderer.getContext().isContextLost()) renderer.forceContextLoss();
    canvas.remove();
  };
}

// The page's static paper backdrop remains available during context loss, on devices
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
