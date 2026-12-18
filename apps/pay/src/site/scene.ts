/**
 * The home page's 3D stage: one glossy cue key carrying the Crowdcue lamp. Scrolling through
 * "One tap, start to finish" presses it and plays one payment's life:
 *
 *   LX 01  [0, .16)    the key is pressed; the lamp goes to STANDBY (violet): the CKB is held
 *   LX 02  [.16, .42)  the payment travels key → hub → streamer's node, locking at each hop
 *   LX 03  [.42, .62)  the stream plays the effect: hats and stars burst from the screen
 *   LX 04  [.62, .82)  GO (lime): it's settled hop by hop back to the key, the locks open
 *   LX 05  [.82, 1]    the other ending: had it not fired, the hold unwinds (amber), not charged
 *
 * Everything is built from three.js primitives (no model files), drawn into one fixed canvas with
 * a transparent background so the page's state wash shows through. The page's light follows the
 * same state colours as the pay page.
 */
import {
  ACESFilmicToneMapping,
  AdditiveBlending,
  CanvasTexture,
  CatmullRomCurve3,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DirectionalLight,
  DynamicDrawUsage,
  ExtrudeGeometry,
  Group,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  Object3D,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  PointLight,
  SRGBColorSpace,
  Scene,
  Shape,
  SphereGeometry,
  Sprite,
  SpriteMaterial,
  TorusGeometry,
  TubeGeometry,
  Vector3,
  WebGLRenderer,
} from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import type { FrameFn } from "./main.js";

const GO = new Color("#c6ff3a");
const STANDBY = new Color("#9b8cff");
const RELEASE = new Color("#ffb648");
const SPOT = new Color("#f3f1fa");

const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const easeOut = (t: number) => 1 - Math.pow(1 - clamp(t), 3);
const easeIO = (t: number) => {
  const x = clamp(t);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
};
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** How much of each state colour the page shows at scene progress p (before the scene: GO, the brand's lit lamp). */
function stateWeights(p: number): { go: number; sb: number; rel: number } {
  const toSb = smooth(0.0, 0.07, p);
  const toGo = smooth(0.62, 0.67, p);
  const toRel = smooth(0.82, 0.87, p);
  const rel = toRel;
  const go = (1 - toSb + toSb * toGo) * (1 - toRel);
  const sb = Math.max(0, 1 - go - rel);
  return { go, sb, rel };
}
function mixState(out: Color, w: { go: number; sb: number; rel: number }): Color {
  return out.setRGB(GO.r * w.go + STANDBY.r * w.sb + RELEASE.r * w.rel, GO.g * w.go + STANDBY.g * w.sb + RELEASE.g * w.rel, GO.b * w.go + STANDBY.b * w.sb + RELEASE.b * w.rel);
}

function glowTexture(): CanvasTexture {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d")!;
  const r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  r.addColorStop(0, "rgba(255,255,255,1)");
  r.addColorStop(0.25, "rgba(255,255,255,0.45)");
  r.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = r;
  g.fillRect(0, 0, 128, 128);
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  return t;
}

/** The streamer's screen: a dark stream with a LIVE pill and a figure, lit up when the effect plays. */
function screenTexture(): CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 288;
  const g = c.getContext("2d")!;
  const bg = g.createLinearGradient(0, 0, 0, 288);
  bg.addColorStop(0, "#221d36");
  bg.addColorStop(1, "#0e0c16");
  g.fillStyle = bg;
  g.fillRect(0, 0, 512, 288);
  g.fillStyle = "rgba(155,140,255,0.18)";
  g.beginPath();
  g.arc(256, 330, 150, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = "#3a3550";
  g.beginPath();
  g.arc(256, 132, 46, 0, Math.PI * 2);
  g.fill();
  g.beginPath();
  g.ellipse(256, 300, 110, 96, 0, Math.PI, 0);
  g.fill();
  g.fillStyle = "#c6ff3a";
  g.beginPath();
  g.roundRect(22, 22, 70, 28, 14);
  g.fill();
  g.fillStyle = "#131a00";
  g.font = "600 15px ui-monospace, Menlo, monospace";
  g.fillText("LIVE", 38, 41);
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  return t;
}

function starShape(outer: number, inner: number): Shape {
  const s = new Shape();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 ? inner : outer;
    const a = (i / 10) * Math.PI * 2 + Math.PI / 2;
    if (i === 0) s.moveTo(Math.cos(a) * r, Math.sin(a) * r);
    else s.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  s.closePath();
  return s;
}

interface Layout {
  tall: boolean;
  fov: number;
  points: [Vector3, Vector3, Vector3];
  heroTarget: Vector3;
  heroOffset: Vector3;
  sceneTarget: Vector3;
  sceneOffset: Vector3;
  /** Shift of the rendered frame, as a fraction of the viewport: x to the right, y upwards. */
  heroShift: [number, number];
  sceneShift: [number, number];
}
function layoutFor(w: number, h: number): Layout {
  const aspect = w / h;
  const tall = w <= 860 || aspect < 0.8;
  if (!tall) {
    return {
      tall,
      fov: 30,
      points: [new Vector3(1.25, 0.02, -0.25), new Vector3(2.9, 0.95, -2.6), new Vector3(5.5, 1.0, -0.3)],
      heroTarget: new Vector3(0, 0.3, 0),
      heroOffset: new Vector3(0.2, 4.1, 9.0),
      sceneTarget: new Vector3(2.8, 0.5, -1.0),
      sceneOffset: new Vector3(-0.6, 7.0, 15.2),
      heroShift: [0.28, 0.09],
      sceneShift: [0.12, 0.03],
    };
  }
  const far = clamp(0.62 / aspect, 1, 1.5);
  return {
    tall,
    fov: 38,
    points: [new Vector3(0.3, 0.02, -1.25), new Vector3(-1.5, 1.0, -3.3), new Vector3(0.7, 1.6, -6.6)],
    heroTarget: new Vector3(0, 0.3, 0),
    heroOffset: new Vector3(0, 4.6, 10.8).multiplyScalar(far),
    sceneTarget: new Vector3(-0.2, 0.9, -3.1),
    sceneOffset: new Vector3(2.4, 11.4, 13.4).multiplyScalar(far),
    heroShift: [0, 0.27],
    sceneShift: [0, 0.14],
  };
}

export function mountScene({ canvas, frames }: { canvas: HTMLCanvasElement; frames: Set<FrameFn> }): void {
  const root = document.documentElement;
  const sceneEl = document.querySelector<HTMLElement>(".scene");
  const stageEl = document.querySelector<HTMLElement>(".stage");
  if (!sceneEl || !stageEl) return;
  const stage: HTMLElement = stageEl;
  // Someone already down the page (a deep link, a reload mid-page): pinning the scene now would
  // move what they're reading, so keep the stacked cards for this visit.
  if (scrollY > innerHeight * 0.6) return;

  const cues = Array.from(sceneEl.querySelectorAll<HTMLElement>(".cue"));
  const rail = Array.from(sceneEl.querySelectorAll<HTMLElement>(".cue-rail li"));
  const washes = {
    go: stageEl.querySelector<HTMLElement>(".wash-go"),
    sb: stageEl.querySelector<HTMLElement>(".wash-standby"),
    rel: stageEl.querySelector<HTMLElement>(".wash-release"),
  };

  const mobile = matchMedia("(pointer: coarse)").matches || innerWidth <= 860;
  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "high-performance" });
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(devicePixelRatio, mobile ? 1.25 : 1.75));
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.outputColorSpace = SRGBColorSpace;

  const scene = new Scene();
  const pmrem = new PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.42;
  pmrem.dispose();
  const sun = new DirectionalLight(0xffffff, 1.1);
  sun.position.set(-3, 6, 5);
  scene.add(sun);

  const camera = new PerspectiveCamera(30, 1, 0.1, 80);
  const glow = glowTexture();

  // ---- The key: base plate, keycap, the lamp mark on top ----------------------------------------
  const key = new Group();
  scene.add(key);
  const base = new Mesh(new RoundedBoxGeometry(2.5, 0.34, 2.5, 5, 0.14), new MeshPhysicalMaterial({ color: "#14121c", roughness: 0.55, metalness: 0.25, clearcoat: 0.4, clearcoatRoughness: 0.3 }));
  base.position.y = -0.17;
  key.add(base);
  const cap = new Group();
  key.add(cap);
  const capMesh = new Mesh(
    new RoundedBoxGeometry(1.95, 0.62, 1.95, 7, 0.27),
    new MeshPhysicalMaterial({ color: "#15121d", roughness: 0.3, metalness: 0.0, clearcoat: 1, clearcoatRoughness: 0.05, iridescence: 0.18, iridescenceIOR: 1.3 }),
  );
  capMesh.position.y = 0.33;
  cap.add(capMesh);
  const capTop = 0.64;

  // The mark, laid flat on the cap: the SVG's hood, bezel and lamp, at 64 units → 1.5.
  const u = 1.5 / 64;
  const mark = new Group();
  mark.rotation.x = -Math.PI / 2;
  mark.position.y = capTop + 0.012;
  cap.add(mark);
  const metal = new MeshPhysicalMaterial({ color: SPOT, roughness: 0.28, metalness: 0.35, clearcoat: 0.6 });
  const hoodArc = 2 * Math.asin(24.4 / 27);
  const hood = new Mesh(new TorusGeometry(27 * u, 3 * u, 14, 64, hoodArc), metal);
  hood.rotation.set(0.62, 0, (Math.PI - hoodArc) / 2);
  hood.position.y = -0.04;
  mark.add(hood);
  const bezel = new Mesh(new TorusGeometry(19 * u, 2.5 * u, 14, 72), metal);
  mark.add(bezel);
  const lampMat = new MeshStandardMaterial({ color: "#0b0a10", emissive: GO.clone(), emissiveIntensity: 1, roughness: 0.25, toneMapped: false });
  const lamp = new Mesh(new SphereGeometry(11.5 * u, 40, 24), lampMat);
  lamp.scale.z = 0.5;
  mark.add(lamp);
  const glint = new Mesh(new SphereGeometry(1, 16, 10), new MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.75, toneMapped: false }));
  glint.scale.set(3.6 * u, 2.3 * u, 0.5 * u);
  glint.position.set(-4.4 * u, 4.4 * u, 11.5 * u * 0.5);
  glint.rotation.z = (35 * Math.PI) / 180;
  mark.add(glint);
  const lampLight = new PointLight(GO.clone(), 6, 7, 1.6);
  lampLight.position.set(0, capTop + 0.5, 0.1);
  cap.add(lampLight);
  const halo = new Sprite(new SpriteMaterial({ map: glow, color: GO.clone(), blending: AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false, opacity: 0.55 }));
  halo.scale.setScalar(2.4);
  halo.position.set(0, capTop + 0.12, 0);
  cap.add(halo);

  // ---- The path, the hub, the screen, the locks (rebuilt when the layout changes) ----------------
  const pathGroup = new Group();
  scene.add(pathGroup);
  const heldMat = new MeshBasicMaterial({ color: STANDBY.clone(), transparent: true, toneMapped: false });
  const settleMat = new MeshBasicMaterial({ color: GO.clone(), transparent: true, toneMapped: false });
  const railMat = new MeshBasicMaterial({ color: "#3a3550", transparent: true, opacity: 0.9 });
  const lockMats = [0, 1, 2].map(() => new MeshBasicMaterial({ color: STANDBY.clone(), transparent: true, toneMapped: false }));
  const tokenMat = new MeshBasicMaterial({ color: STANDBY.clone(), toneMapped: false });
  const tokenHalo = new Sprite(new SpriteMaterial({ map: glow, color: STANDBY.clone(), blending: AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false }));
  tokenHalo.scale.setScalar(0.9);
  const token = new Mesh(new SphereGeometry(0.11, 24, 16), tokenMat);
  token.add(tokenHalo);
  const hubRingMat = new MeshBasicMaterial({ color: STANDBY.clone(), toneMapped: false });
  const screenMat = new MeshBasicMaterial({ map: screenTexture(), toneMapped: false, color: new Color(0.3, 0.3, 0.3) });
  const screenGlow = new Sprite(new SpriteMaterial({ map: glow, color: SPOT.clone(), blending: AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false, opacity: 0 }));
  const darkMat = new MeshPhysicalMaterial({ color: "#1a1725", roughness: 0.4, metalness: 0.2, clearcoat: 0.8, clearcoatRoughness: 0.15, transparent: true });

  interface Built {
    curve: CatmullRomCurve3;
    held: Mesh<TubeGeometry>;
    settle: Mesh<TubeGeometry>;
    locks: Mesh[];
    lockT: number[];
    screenPos: Vector3;
    hubPos: Vector3;
    keyPos: Vector3;
    segs: number;
    radial: number;
  }
  let built: Built | null = null;
  let layout = layoutFor(innerWidth, innerHeight);

  function buildPath(l: Layout): Built {
    for (const c of [...pathGroup.children]) {
      pathGroup.remove(c);
      if (c instanceof Mesh && c.geometry !== token.geometry) c.geometry.dispose();
    }
    const [k, hub, scr] = l.points;
    const mid1 = k.clone().lerp(hub, 0.5).add(new Vector3(0, 0.55, 0));
    const mid2 = hub.clone().lerp(scr, 0.5).add(new Vector3(0, 0.55, 0));
    const curve = new CatmullRomCurve3([k.clone(), mid1, hub.clone().add(new Vector3(0, 0.3, 0)), mid2, scr.clone().add(new Vector3(-0.25, -0.68, -0.3))], false, "catmullrom", 0.4);
    const rev = new CatmullRomCurve3([...curve.points].reverse(), false, "catmullrom", 0.4);
    const segs = 220;
    const radial = 10;
    pathGroup.add(new Mesh(new TubeGeometry(curve, segs, 0.018, 6), railMat));
    const held = new Mesh(new TubeGeometry(curve, segs, 0.042, radial), heldMat);
    const settle = new Mesh(new TubeGeometry(rev, segs, 0.05, radial), settleMat);
    pathGroup.add(held, settle);
    // The hub: a hexagonal node with a lit ring.
    const hubMesh = new Mesh(new CylinderGeometry(0.58, 0.58, 0.32, 6), darkMat);
    hubMesh.position.copy(hub);
    const ring = new Mesh(new TorusGeometry(0.62, 0.025, 8, 6), hubRingMat);
    ring.rotation.x = Math.PI / 2;
    ring.rotation.z = Math.PI / 6;
    ring.position.copy(hub).add(new Vector3(0, 0.17, 0));
    pathGroup.add(hubMesh, ring);
    // The streamer's screen: a bezel and the stream on it.
    const screen = new Group();
    screen.position.copy(scr).add(new Vector3(0, 0.55, -0.3));
    screen.lookAt(l.sceneTarget.clone().add(l.sceneOffset).setY(screen.position.y));
    const bez = new Mesh(new RoundedBoxGeometry(2.3, 1.38, 0.12, 4, 0.06), darkMat);
    const panel = new Mesh(new PlaneGeometry(2.1, 1.18), screenMat);
    panel.position.z = 0.065;
    const stand = new Mesh(new CylinderGeometry(0.05, 0.05, 0.6, 12), darkMat);
    stand.position.y = -0.95;
    const foot = new Mesh(new CylinderGeometry(0.42, 0.42, 0.06, 32), darkMat);
    foot.position.y = -1.25;
    screenGlow.position.set(0, 0, 0.3);
    screenGlow.scale.set(4.2, 3.0, 1);
    screen.add(bez, panel, stand, foot, screenGlow);
    pathGroup.add(screen);
    // The locks: a ring around the path at each hop, closed while the payment is held there.
    const lockT = [0.05, 0.5, 0.95];
    const locks = lockT.map((t, i) => {
      const m = new Mesh(new TorusGeometry(0.24, 0.035, 10, 40), lockMats[i]!);
      m.position.copy(curve.getPointAt(t));
      m.lookAt(m.position.clone().add(curve.getTangentAt(t)));
      m.scale.setScalar(0.0001);
      pathGroup.add(m);
      return m;
    });
    pathGroup.add(token);
    return { curve, held, settle, locks, lockT, screenPos: screen.position.clone(), hubPos: hub.clone(), keyPos: k.clone(), segs, radial };
  }
  built = buildPath(layout);

  // ---- The effect: hats and stars from the screen (scroll), and a small star pop from the key (click)
  const dummy = new Object3D();
  const starGeo = new ExtrudeGeometry(starShape(0.13, 0.058), { depth: 0.04, bevelEnabled: false });
  starGeo.center();
  const hatGeo = new ConeGeometry(0.1, 0.26, 20);
  const stars = new InstancedMesh(starGeo, new MeshStandardMaterial({ color: SPOT, emissive: SPOT, emissiveIntensity: 0.35, roughness: 0.4, metalness: 0.1 }), 18);
  const hats = new InstancedMesh(hatGeo, new MeshStandardMaterial({ color: GO, emissive: GO, emissiveIntensity: 0.35, roughness: 0.35 }), 12);
  const pops = new InstancedMesh(starGeo, new MeshStandardMaterial({ color: GO, emissive: GO, emissiveIntensity: 0.6, roughness: 0.4 }), 12);
  for (const m of [stars, hats, pops]) {
    m.instanceMatrix.setUsage(DynamicDrawUsage);
    m.frustumCulled = false;
    scene.add(m);
  }
  const rnd = seeded(7);
  const burstSeeds = Array.from({ length: 30 }, () => ({ vx: (rnd() - 0.5) * 3.0, vy: 0.9 + rnd() * 1.6, vz: 1.6 + rnd() * 2.4, spin: (rnd() - 0.5) * 9, tilt: rnd() * Math.PI, delay: rnd() * 0.25, size: 0.75 + rnd() * 0.6 }));
  const popSeeds = Array.from({ length: 12 }, (_, i) => {
    const a = (i / 12) * Math.PI * 2 + rnd() * 0.4;
    return { vx: Math.cos(a) * (1.1 + rnd()), vy: 2.6 + rnd() * 1.6, vz: Math.sin(a) * (1.1 + rnd()), spin: (rnd() - 0.5) * 10, size: 0.6 + rnd() * 0.5 };
  });

  // ---- DOM tags that follow the path's three parties during the scene ----------------------------
  const tags = ["Your wallet", "Hub", "Streamer's node"].map((text) => {
    const el = document.createElement("span");
    el.className = "stage-tag";
    el.textContent = text;
    stageEl.append(el);
    return el;
  });

  // ---- Measurements, input, sizing -------------------------------------------------------------
  let sceneTop = 0;
  let sceneLen = 1;
  let vw = 0;
  let vh = 0;
  const measure = () => {
    const r = sceneEl.getBoundingClientRect();
    sceneTop = r.top + scrollY;
    sceneLen = Math.max(1, r.height - innerHeight);
  };
  const resize = () => {
    vw = canvas.clientWidth || innerWidth;
    vh = canvas.clientHeight || innerHeight;
    renderer.setSize(vw, vh, false);
    camera.aspect = vw / vh;
    const next = layoutFor(vw, vh);
    if (next.tall !== layout.tall) built = buildPath(next);
    layout = next;
    camera.fov = layout.fov;
    camera.updateProjectionMatrix();
    measure();
  };
  resize();
  addEventListener("resize", resize);
  new ResizeObserver(measure).observe(document.body);

  let px = 0;
  let py = 0;
  let tiltX = 0;
  let tiltY = 0;
  addEventListener(
    "pointermove",
    (e) => {
      px = (e.clientX / innerWidth - 0.5) * 2;
      py = (e.clientY / innerHeight - 0.5) * 2;
    },
    { passive: true },
  );
  let popAt = -10;
  const now = () => performance.now() / 1000;
  document.querySelector(".key-hit")?.addEventListener("click", () => {
    popAt = now();
  });

  canvas.addEventListener("webglcontextlost", () => {
    frames.delete(frame);
    root.classList.remove("has-3d");
  });

  // ---- The frame --------------------------------------------------------------------------------
  const born = now();
  const stateCol = new Color();
  const tmpCol = new Color();
  const camPos = new Vector3();
  const camTarget = new Vector3();
  const v = new Vector3();
  let first = true;
  let lastActive = -2;

  function frame(): void {
    if (!built) return;
    const t = now();
    const y = scrollY;
    const g = clamp(y / Math.max(1, sceneTop));
    const pRaw = (y - sceneTop) / sceneLen;
    const p = clamp(pRaw);
    const inScene = pRaw > -0.06;
    const post = clamp((y - (sceneTop + sceneLen)) / (innerHeight * 0.7));
    stage.style.opacity = String(1 - post);
    if (post >= 1 && !first) return;

    // Camera: from the hero's close look at the key to the whole path, done by LX 01's end.
    const uCam = pRaw < 0 ? g * 0.7 : 0.7 + 0.3 * clamp(pRaw / 0.12);
    const cb = easeIO(clamp((uCam - 0.15) / 0.85));
    camTarget.lerpVectors(layout.heroTarget, layout.sceneTarget, cb);
    camPos.lerpVectors(layout.heroOffset, layout.sceneOffset, cb).add(camTarget);
    camPos.y += Math.sin(t * 0.35) * 0.06 * (1 - cb);
    camera.position.copy(camPos);
    camera.lookAt(camTarget);
    const sx = lerp(layout.heroShift[0], layout.sceneShift[0], cb);
    const sy = lerp(layout.heroShift[1], layout.sceneShift[1], cb);
    camera.setViewOffset(vw, vh, -sx * vw, sy * vh, vw, vh);

    pathGroup.visible = cb > 0.2;
    railMat.opacity = 0.9 * smooth(0.2, 0.7, cb);
    darkMat.opacity = smooth(0.2, 0.6, cb);

    // State colour for the lamp, the path, the washes.
    const w = pRaw < 0 ? { go: 1, sb: 0, rel: 0 } : stateWeights(p);
    mixState(stateCol, w);

    // Lamp warm-up (a cue light flickering on), the click pop, the scroll press.
    const age = t - born;
    const warm = age < 1.3 ? clamp(age / 1.3) ** 2 * (0.6 + 0.4 * (Math.sin(age * 41) > -0.2 ? 1 : 0)) : 1;
    const dp = t - popAt;
    const pulse = dp < 0 || dp > 2 ? 0 : dp < 0.08 ? dp / 0.08 : Math.max(-0.3, Math.exp(-(dp - 0.08) * 7) * Math.cos((dp - 0.08) * 15));
    const press = Math.max(smooth(0.01, 0.06, p) * (1 - smooth(0.1, 0.16, p)) * (inScene ? 1 : 0), pulse);
    cap.position.y = -0.14 * press;
    const flash = dp > 0 && dp < 0.6 ? 1 - dp / 0.6 : 0;
    lampMat.emissive.copy(stateCol);
    lampMat.emissiveIntensity = warm * 0.96;
    lampLight.color.copy(stateCol);
    lampLight.intensity = warm * (5 + 6 * press + 8 * flash);
    halo.material.color.copy(stateCol);
    halo.material.opacity = warm * (0.42 + 0.3 * press + 0.45 * flash);
    halo.scale.setScalar(2.2 + 0.5 * press + 0.9 * flash);

    // The key idles in the hero: a slow float and a tilt toward the pointer.
    const idle = 1 - cb;
    tiltX = lerp(tiltX, py * 0.1 * idle, 0.06);
    tiltY = lerp(tiltY, px * 0.1 * idle, 0.06);
    key.position.y = Math.sin(t * 0.9) * 0.05 * idle;
    key.rotation.set(tiltX + 0.02 * Math.sin(t * 0.6) * idle, -0.42 * idle + tiltY + Math.sin(t * 0.4) * 0.04 * idle, 0);

    // The held payment travels out (LX 02), and unwinds back in the other ending (LX 05).
    const out = easeIO(clamp((p - 0.17) / 0.23));
    const back = easeIO(clamp((p - 0.86) / 0.12));
    const held = inScene ? out * (1 - back) : 0;
    const unit = built.radial * 6;
    built.held.geometry.setDrawRange(0, Math.round(held * built.segs) * unit);
    tmpCol.copy(STANDBY).lerp(RELEASE, w.rel);
    heldMat.color.copy(tmpCol);
    heldMat.opacity = held > 0.001 ? 1 : 0;
    const settle = easeIO(clamp((p - 0.635) / 0.15));
    built.settle.geometry.setDrawRange(0, Math.round(settle * built.segs) * unit);
    settleMat.opacity = settle > 0.001 ? 1 - smooth(0.82, 0.86, p) : 0;
    const tokenOn = (p > 0.165 && p < 0.42) || (p > 0.86 && p < 0.985);
    token.visible = inScene && tokenOn && held > 0.002;
    if (token.visible) {
      built.curve.getPointAt(clamp(held, 0.001, 0.999), v);
      token.position.copy(v);
      tokenMat.color.copy(tmpCol);
      tokenHalo.material.color.copy(tmpCol);
    }
    hubRingMat.color.copy(stateCol);

    // Locks: close as the payment reaches each hop; open on GO from the streamer back; in the other
    // ending they close again in amber and open as the hold unwinds past them.
    for (let i = 0; i < 3; i++) {
      const lt = built.lockT[i]!;
      let scale = 0;
      let alpha = 1;
      const col = lockMats[i]!.color;
      if (p < 0.62) {
        scale = easeOut(clamp((out - lt + 0.04) / 0.1));
        col.copy(STANDBY);
      } else if (p < 0.82) {
        const open = clamp((p - (0.645 + (2 - i) * 0.035)) / 0.06);
        scale = 1 + open * 0.9;
        alpha = 1 - open;
        col.copy(STANDBY).lerp(GO, clamp(open * 3));
      } else {
        const front = 1 - back;
        const close = easeOut(clamp((p - 0.82) / 0.035));
        const open = clamp((lt - front) / 0.08);
        scale = close * (1 + open * 0.9);
        alpha = 1 - open;
        col.copy(RELEASE);
      }
      const m = built.locks[i]!;
      m.visible = inScene && scale > 0.01 && alpha > 0.01;
      m.scale.setScalar(Math.max(0.0001, scale));
      lockMats[i]!.opacity = alpha;
      m.rotation.z += 0.01;
    }

    // The screen lights when the stream plays it (LX 03), and stays dark in the other ending.
    const on = smooth(0.43, 0.5, p) * (1 - smooth(0.83, 0.88, p));
    screenMat.color.setScalar(0.28 + 0.72 * on);
    screenGlow.material.opacity = 0.22 * on;

    // The burst: scrubbed by scroll, so it plays forwards and backwards with the page.
    const b = clamp((p - 0.43) / 0.3);
    const origin = built.screenPos;
    let si = 0;
    let hi = 0;
    for (let i = 0; i < burstSeeds.length; i++) {
      const s = burstSeeds[i]!;
      const tau = clamp((b - s.delay * 0.4) / 0.75) * 1.5;
      const fade = tau <= 0 || b >= 1 ? 0 : Math.min(1, tau * 5) * (1 - smooth(1.05, 1.5, tau));
      dummy.position.set(origin.x + s.vx * tau, origin.y + s.vy * tau - 1.5 * tau * tau, origin.z + 0.2 + s.vz * tau);
      dummy.rotation.set(s.tilt + s.spin * tau, s.spin * tau * 0.7, s.tilt);
      dummy.scale.setScalar(Math.max(0.0001, fade * s.size));
      dummy.updateMatrix();
      if (i % 5 < 3 && si < stars.count) stars.setMatrixAt(si++, dummy.matrix);
      else if (hi < hats.count) hats.setMatrixAt(hi++, dummy.matrix);
    }
    stars.instanceMatrix.needsUpdate = true;
    hats.instanceMatrix.needsUpdate = true;

    // The click pop: a few lime stars from the lamp.
    for (let i = 0; i < popSeeds.length; i++) {
      const s = popSeeds[i]!;
      const tau = clamp(dp, 0, 1.6);
      const fade = dp < 0 || dp > 1.6 ? 0 : Math.min(1, tau * 8) * (1 - smooth(0.9, 1.6, tau));
      dummy.position.set(key.position.x + s.vx * tau * 0.8, capTop + 0.3 + s.vy * tau - 3.2 * tau * tau, s.vz * tau * 0.8);
      dummy.rotation.set(s.spin * tau, s.spin * tau * 0.6, 0);
      dummy.scale.setScalar(Math.max(0.0001, fade * s.size));
      dummy.updateMatrix();
      pops.setMatrixAt(i, dummy.matrix);
    }
    pops.instanceMatrix.needsUpdate = true;

    // The page around it: the state wash, the active cue card, the rail.
    const washScale = 1 - post;
    if (washes.go) washes.go.style.opacity = String((pRaw < 0 ? 0.55 : 0.6 * w.go) * washScale);
    if (washes.sb) washes.sb.style.opacity = String((pRaw < 0 ? 0 : w.sb) * washScale);
    if (washes.rel) washes.rel.style.opacity = String((pRaw < 0 ? 0 : w.rel) * washScale);
    const active = !inScene || pRaw > 1.02 ? -1 : p < 0.16 ? 0 : p < 0.42 ? 1 : p < 0.62 ? 2 : p < 0.82 ? 3 : 4;
    if (active !== lastActive) {
      cues.forEach((c, i) => c.classList.toggle("is-active", i === active));
      rail.forEach((r, i) => r.classList.toggle("is-done", i <= active));
      lastActive = active;
    }

    // Tags over the three parties, while the whole path is in view.
    const tagOn = inScene && pRaw < 1.0 ? smooth(0.6, 0.95, cb) : 0;
    const spots = [v.set(0, capTop + 0.95, 0).clone(), built.hubPos.clone().setY(built.hubPos.y + 0.7), built.screenPos.clone().setY(built.screenPos.y + 1.0)];
    tags.forEach((el, i) => {
      v.copy(spots[i]!).project(camera);
      const x = (v.x * 0.5 + 0.5) * vw;
      const yy = (-v.y * 0.5 + 0.5) * vh;
      el.style.opacity = String(tagOn);
      el.style.transform = `translate3d(${x.toFixed(1)}px, ${yy.toFixed(1)}px, 0) translate(-50%, -100%)`;
    });

    renderer.render(scene, camera);
    if (first) {
      first = false;
      root.classList.add("has-3d");
      requestAnimationFrame(measure);
    }
  }
  frames.add(frame);
}
