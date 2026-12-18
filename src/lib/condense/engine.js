/**
 * engine.js — the cloud, drawn on a canvas.
 *
 * The field: a square frame; inside it the archive as a board of pins, seen
 * at a slant and turning slowly with the clock. With the mouse on the field
 * it lies flat in a quarter of a second and holds still, seen from straight
 * above (setFlat); the board carries its pins, so they go with it at once. The middle is now, the
 * distance out is time until due, the direction is the case. Every entry
 * pushes the pins round it up into a soft hill (wider the more is written in
 * it, taller if it is high priority) with a small dot on its top; a late
 * entry's hill is red. Chosen entries carry trackers (corner brackets, a
 * leader to their name, a line to the next one).
 *
 * Opening an entry leaves the frame where it is: the board thins away while
 * points come together, in the same square, into the entry's own cloud, with
 * its steps as smaller clouds around it. Closing lets them go back.
 *
 * Groups of points, each a set of typed arrays:
 *   cloud   the archive: the pins, then each entry's dot
 *   detail  the opened entry and its steps
 *   free    a new sentence streaming in, a finished entry breaking up
 * Every point springs toward a home with damping set from its stiffness, so
 * it arrives without overshooting (critically damped, near enough). A point
 * of the board keeps its place on the board (fx, fy, and its height pz); its
 * home on the screen is worked out again every frame as the board turns.
 *
 * Drawing is one path per opacity band, not a fill per point.
 *
 * Arriving from another screen of points (the calendar), the cloud starts
 * where that screen's points were and its frame from that screen's frame, and
 * springs into place (lib/condense/handoff.js).
 */

import { hash } from './model.js';
import { collect, matchStarts, take } from './handoff.js';

const INK = 'rgb(236,236,232)';
const BG = '#050506';
const LATE = '#FF5A4E';
const DETAIL_CAP = 3800;
const FREE_CAP = 16000;    // as many as a screen can hand over (handoff.js CAP)
const PEND_CAP = 2400;     // a sentence's worth of points on its way into the cloud
const PEND_MS = 7000;      // after this, points still waiting for their entry let go
const BANDS = 6;
const HOVER_DIM = 0.6;     // how far everything else steps back while a knot is hovered

export function rng(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function gauss(r) { let u = 0, v = 0; while (!u) u = r(); while (!v) v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
/* Fast at first, then a long slow settle: how the camera moves. */
export const easeOut = (t) => 1 - Math.pow(1 - t, 4);
/* How long a frame takes to change shape when arriving from another screen. */
export const ARRIVE_MS = 1100;
const ZOOM_MS = 900;
const lerp = (a, b, t) => a + (b - a) * t;

export function group(cap, extra = []) {
  const g = { n: 0, cap };
  for (const k of ['x', 'y', 'vx', 'vy', 'hx', 'hy', 'a', 'k', 'd', 'ph', 'sz', 'm', ...extra]) g[k] = new Float32Array(cap);
  g.band = new Uint8Array(cap);
  return g;
}
/* Damping that stops a spring of stiffness k without a bounce. */
export const dampFor = (k) => Math.max(0.3, 1 - 1.95 * Math.sqrt(k));

/** 0 … n-1 in a random order. */
export function shuffled(n, r) {
  const p = new Int32Array(n);
  for (let i = 0; i < n; i++) p[i] = i;
  for (let i = n - 1; i > 0; i--) { const j = (r() * (i + 1)) | 0; const t = p[i]; p[i] = p[j]; p[j] = t; }
  return p;
}

/**
 * Where a point with no place of its own in a picture should land: the
 * picture's homes (`at(j)` puts home j on the screen, `use(j)` says whether it
 * counts) and back a function from (x, y) to the index of a home near there,
 * a random one of the nearest ring of them, so the points that land spread
 * over the nearest stretch instead of piling onto one point. -1 if none.
 */
export function homesNear(n, at, use, r) {
  const C = 36, cells = new Map(), all = [];
  const key = (cx, cy) => (cx + 4096) * 8192 + (cy + 4096);
  const clamp = (v) => Math.max(-4000, Math.min(4000, v));
  for (let j = 0; j < n; j++) {
    if (!use(j)) continue;
    const [x, y] = at(j);
    const k = key(clamp(Math.floor(x / C)), clamp(Math.floor(y / C)));
    let list = cells.get(k);
    if (!list) cells.set(k, (list = []));
    list.push(j);
    all.push(j);
  }
  return (x, y) => {
    if (!all.length) return -1;
    const cx = clamp(Math.floor(x / C)), cy = clamp(Math.floor(y / C));
    for (let R = 0; R <= 14; R++) {
      let pick = -1, seen = 0;
      const look = (dx, dy) => {
        const list = cells.get(key(cx + dx, cy + dy));
        if (list) for (const j of list) { seen++; if (r() * seen < 1) pick = j; }
      };
      if (R === 0) look(0, 0);
      else {
        for (let d = -R; d <= R; d++) { look(d, -R); look(d, R); }
        for (let d = -R + 1; d < R; d++) { look(-R, d); look(R, d); }
      }
      if (pick >= 0) return pick;
    }
    return all[(r() * all.length) | 0];
  };
}

/* The board of pins. tilt is how far it leans back (radians); turn how fast
   it goes round (radians a second: once every seven minutes); gap the room
   between two pins (px, so a phone's board is no denser than a desktop's);
   reach its radius against the field's; scale its size on the screen
   against the flat field; drop how far below the frame's middle its middle
   sits (in frame sides), for the hills to rise into the room above; lift a
   lone hill's height against the field's radius; width a hill's spread
   against its entry's size; high how much taller a high-priority entry
   stands; a0, a1 a pin's brightness on the flat and at a hilltop; cap the
   radius of the dot on a hilltop (px, least and most); yaw0 where the turn
   starts from; flatMs how long it takes to lie flat (setFlat) or tip back. */
const PIN = { tilt: 0.95, turn: 0.015, gap: 14, reach: 1.06, scale: 0.92, drop: 0.05, lift: 0.24, width: 2.4, high: 1.4, a0: 0.2, a1: 0.6, cap: [2.6, 4], yaw0: -0.3, flatMs: 240 };
export const FLAT_MS = PIN.flatMs;
// Lying flat or tipping back starts at full speed and settles, so it answers the mouse at once.
const outEase = (t) => 1 - (1 - t) ** 3;

/* Layers: the field tipped back and pulled apart into a pane per case, each
   turned so its own slice of the field faces the eye. tilt and yaw in
   radians; scale is a pane's size against the frame; persp how far the eye
   sits (in frame sides); gapMax the most room between two panes. */
const LAYER = { ms: 1500, tilt: 1.08, yaw: -0.36, scale: 0.8, persp: 4, gapMax: 0.34 };
function inQuad(q, x, y) {
  let sg = 0;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = q[i], [bx, by] = q[(i + 1) % 4];
    const c = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
    if (!c) continue;
    if (!sg) sg = Math.sign(c); else if (Math.sign(c) !== sg) return false;
  }
  return true;
}

/**
 * An entry as a dot: a small solid circle of points, a pixel apart, its rim a
 * little softer, the size of a node in a note graph (a radius of 3.6 to 5.5px,
 * by how big the entry is). Points are [dx, dy, alpha] from its centre.
 */
function dotOf(r) {
  const P = [], n = Math.ceil(r);
  for (let y = -n; y <= n; y++) for (let x = -n; x <= n; x++) {
    const q = Math.hypot(x, y);
    if (q <= r) P.push([x, y, q > r - 0.9 ? 0.6 : 0.95]);
  }
  return P;
}

/*
 * Entries of one case due about the same day land on one spot, and the late
 * ones all crowd round now. Nudge them apart: round the ring far more than
 * across it (the ring is when it is due), staying inside the case's slice and
 * near their own ring. Any that still crowd come out smaller. Works on the
 * knots' kx, ky and R in place; the same entries always land the same way.
 */
function spread(knots, entries, cases, cx, cy, RC) {
  const n = knots.length;
  if (n < 2) return;
  const caseAng = new Map(cases.map((c) => [c.id, c.angle]));
  const half = ((360 / Math.max(1, cases.length)) * 0.48 * Math.PI) / 180;
  const lim = entries.map((e) => ({ a0: ((caseAng.get(e.caseId) ?? e.angle) * Math.PI) / 180, lo: Math.max(0.03, e.rn - 0.07) * RC, hi: Math.min(1, e.rn + 0.07) * RC }));   // never out past the frame
  const need = (A, B) => (A.R + B.R) * 0.9 + 4;
  const nudge = (K, mx, my) => {
    const rx = K.kx - cx, ry = K.ky - cy, rl = Math.hypot(rx, ry) || 1, ux = rx / rl, uy = ry / rl, along = mx * ux + my * uy;
    K.kx += mx - ux * along * 0.65; K.ky += my - uy * along * 0.65;
  };
  const hold = (K, L) => {
    let a = Math.atan2(K.ky - cy, K.kx - cx), r = Math.hypot(K.kx - cx, K.ky - cy);
    let da = Math.atan2(Math.sin(a - L.a0), Math.cos(a - L.a0));
    da = Math.max(-half, Math.min(half, da)); a = L.a0 + da;
    r = Math.max(L.lo, Math.min(L.hi, r));
    K.kx = cx + Math.cos(a) * r; K.ky = cy + Math.sin(a) * r;
  };
  for (let it = 0; it < 80; it++) {
    let moved = false;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const A = knots[i], B = knots[j];
      let dx = B.kx - A.kx, dy = B.ky - A.ky, d = Math.hypot(dx, dy);
      const want = need(A, B);
      if (d >= want) continue;
      if (d < 0.01) { const t = i * 2.399 + j * 1.13; dx = Math.cos(t); dy = Math.sin(t); d = 1; }
      const push = ((want - d) * 0.3) / d;
      nudge(A, -dx * push, -dy * push); nudge(B, dx * push, dy * push);
      moved = true;
    }
    for (let i = 0; i < n; i++) hold(knots[i], lim[i]);
    if (!moved) break;
  }
  const shrink = new Array(n).fill(1);
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const A = knots[i], B = knots[j], d = Math.hypot(B.kx - A.kx, B.ky - A.ky), want = need(A, B);
    if (d >= want) continue;
    const f = Math.max(0.55, (d - 4) / ((A.R + B.R) * 0.9));
    shrink[i] = Math.min(shrink[i], f); shrink[j] = Math.min(shrink[j], f);
  }
  for (let i = 0; i < n; i++) knots[i].R *= shrink[i];
}

export class Cloud {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.w = 0; this.h = 0; this.dpr = 1;
    this.cloud = group(1, ['kind', 'ent']);
    this.detail = group(DETAIL_CAP, ['sat', 'tx', 'ty', 'ox', 'oy']);
    this.free = group(FREE_CAP, ['life']);
    this.freeAt = 0;
    this.pend = group(PEND_CAP, ['delay']);
    this.pendTo = null; this.pendAt = 0;
    this.model = null;
    this.pos = new Map();       // entry id → [x, y], field coordinates
    this.knotR = new Map();
    this.entIndex = new Map();  // entry id → index in model.entries
    this.lateIds = [];
    this.tracked = [];          // entry ids, in the order their line runs
    this.labelDy = new Map();   // id -> how far its name was pushed down to clear another
    this.labelSide = new Map(); // id -> true when its name is on the right (set by the view, which knows the names' widths)
    this.labelDx = new Map();   // id -> how far further out it was pushed to clear a bracket
    this.rings = true;
    this.ringRn = [];
    // Camera: z 0 is the field, 1 is inside an opened entry.
    this.z = 0; this.zT = 0; this.zFrom = 0; this.zAt = 0;
    this.openId = null; this.sats = []; this.satDone = new Map();
    this.cloudDim = 1; this.cloudDimT = 1;
    this.lens = { x: 0, y: 0, r: 130, on: 0, onT: 0 };
    this.lensTrack = [];
    this.drag = null;           // { id, dx, dy, to: [x, y] | null }
    this.hoverId = null;        // the knot under a mouse: lifted a little, brighter, the rest a touch dimmer
    this.hoverEi = -2; this.hover = 0;
    this.ghost = null;         // { x, y, from: [x, y] }
    this.calm = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    this.raf = 0;
    this.t0 = performance.now();
    this.loop = this.loop.bind(this);
    this.snap = take();         // points left by the screen before, if any
    this.arriveFrom = null;
    // Layers: 0 the flat field, 1 a pane per case (setLayers).
    this.layersV = 0; this.layersT = 0; this.layersFrom = 0; this.layersAt = 0;
    this.lay = null;            // the panes' shape this frame, while there are any
    this.paneHover = -1;        // the case (its index) whose pane is under the mouse
    this.paneA = new Float32Array(0);
    this.entCase = [];          // entry index → case index
    this.paneSlot = []; this.paneCount = 0;
    this.flagTop = new Map();   // id → the y its flag's stem reaches up to (set by the view)
    // The board: its turn this frame (cos, sin), its size and middle on the screen.
    this.yc = 1; this.ys = 0; this.bs = PIN.scale; this.by = 0;
    this.tc = Math.cos(PIN.tilt); this.ts = Math.sin(PIN.tilt);   // its tilt this frame (cos, sin)
    // It starts turned by the clock, so it is about where it was left.
    this.yaw = PIN.yaw0 + (this.calm ? 0 : ((Date.now() / 1000) * PIN.turn) % (2 * Math.PI));
    this.turnAt = performance.now();
    // 2D: 0 tipped back, 1 lying flat, seen from straight above (setFlat).
    this.flatV = 0; this.flatT = 0; this.flatFrom = 0; this.flatAt = 0;
    this.flat = new Map();      // entry id → [u, v, z]: its hilltop on the board, from now
    this.pinN = 0;              // the cloud's first pinN points are the pins
    this.onFrame = null;        // the view's, after each frame (names ride with their nodes)
  }

  start() { if (!this.raf) this.raf = requestAnimationFrame(this.loop); }
  stop() { cancelAnimationFrame(this.raf); this.raf = 0; }

  /** Every visible point, and the frame, for the next screen to start from. */
  snapshot() {
    const fr = this.frameNow(), h = fr.side / 2;
    return collect([this.cloud, this.detail, this.free, this.pend], { x0: fr.cx - h, y0: fr.cy - h, x1: fr.cx + h, y1: fr.cy + h });
  }

  /* --------------------------------- layout -------------------------------- */

  resize(w, h) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.w = w; this.h = h; this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = `${w}px`; this.canvas.style.height = `${h}px`;
    this.portrait = h > w * 1.1;
    // The frame sits dead centre with nothing above or below it. On a wide
    // screen the words go in the columns either side; on a tall one, under it.
    let side;
    if (this.portrait) {
      side = Math.max(240, Math.min(w - 80, h - 330) * 0.9);
      this.field = { cx: w / 2, cy: Math.min(h / 2, 70 + side / 2 + Math.max(0, (h - 330 - side) / 2)), side };
      this.panelTop = this.field.cy + side / 2 + 24;
      this.room = side;
    } else {
      const room = Math.max(240, Math.min(h - 120, w - 2 * 270));
      side = Math.max(240, room * 0.88);   // a little inside the room it has; the columns keep theirs
      this.field = { cx: w / 2, cy: h / 2, side };
      this.panelW = Math.max(200, Math.min(280, (w - room) / 2 - 72));
      this.room = room;
    }
    this.dframe = this.field;        // an opened entry stays in the same square
    this.cx = this.field.cx; this.cy = this.field.cy;
    this.R = side * 0.47;
    this.bs = PIN.scale;
    this.by = this.cy + side * PIN.drop * (1 - this.flatV);
    if (this.model) this.setModel(this.model, { keep: false });
    if (this.openId != null && this.openEntry && this.zT === 1) this.open(this.openEntry, { refresh: true });
  }

  /** The flat field: where a direction and distance from now lie, before the board is tipped and turned. */
  flatPolar(deg, rn) {
    const a = (deg * Math.PI) / 180;
    return [this.cx + Math.cos(a) * rn * this.R, this.cy + Math.sin(a) * rn * this.R];
  }

  /** Where a new entry at this direction and distance would stand on the screen now (on a lone hill's top). */
  polar(deg, rn) {
    const [x, y] = this.flatPolar(deg, rn);
    return this.onBoard(x - this.cx, y - this.cy, this.lift(1));
  }

  /** The board as it is now: how far it lies flat, its tilt and middle, and its turn, which slows to a stop while it lies flat. Still for reduced motion. */
  turn(now = performance.now()) {
    this.flatV = this.flatFrom + (this.flatT - this.flatFrom) * outEase(Math.min(1, Math.max(0, now - this.flatAt) / PIN.flatMs));
    const tilt = PIN.tilt * (1 - this.flatV);
    this.tc = Math.cos(tilt); this.ts = Math.sin(tilt);
    if (this.field) this.by = this.cy + this.field.side * PIN.drop * (1 - this.flatV);
    const dt = Math.min(0.1, Math.max(0, (now - this.turnAt) / 1000));
    this.turnAt = now;
    if (!this.calm) this.yaw = (this.yaw + dt * PIN.turn * (1 - this.flatV)) % (2 * Math.PI);
    this.yc = Math.cos(this.yaw); this.ys = Math.sin(this.yaw);
  }

  /** 2D: the board lies flat and is seen from straight above (the hills show only as brighter pins), so how far each entry is from now reads true. */
  setFlat(on) {
    const t = on ? 1 : 0;
    if (t === this.flatT) return;
    const now = performance.now();
    this.flatFrom = this.flatFrom + (this.flatT - this.flatFrom) * outEase(Math.min(1, Math.max(0, now - this.flatAt) / PIN.flatMs));
    this.flatT = t; this.flatAt = now;
  }

  /** A point of the board, (u, v) from now and z up, on the screen as the board is turned now. */
  onBoard(u, v, z = 0) {
    return [this.cx + (u * this.yc - v * this.ys) * this.bs, this.by + ((u * this.ys + v * this.yc) * this.tc - z * this.ts) * this.bs];
  }

  /** How high the pins stand where the hills sum to f: a lone hill is lift, a crowd rises more slowly. */
  lift(f) { return (this.R * PIN.lift * f) / (1 + 0.3 * f); }

  /** A point on a time ring as it lies on the board (an ellipse, a circle in 2D; the turning does not move it); a is its angle. */
  ringPoint(rn, a) {
    const r = rn * this.R * this.bs;
    return [this.cx + Math.cos(a) * r, this.by + Math.sin(a) * r * this.tc];
  }

  /** The frame as it is drawn now (it moves when an entry is opened). */
  frameNow() {
    const e = this.z, f = this.field, d = this.dframe;
    return { cx: lerp(f.cx, d.cx, e), cy: lerp(f.cy, d.cy, e), side: lerp(f.side, d.side, e) };
  }

  /** Field coordinates → the screen (there is no camera: the frame never moves). */
  cam(x, y) { return [x, y]; }

  /* -------------------------------- the cloud ------------------------------- */

  setModel(model, { keep = true } = {}) {
    const first = !this.model;
    const old = this.cloud;
    const oldStart = this.entStart || new Map();
    const oldPins = this.pinN;
    this.model = model;
    const r = rng(11);
    // Arriving from another screen of points: every point starts at the
    // matching place in it and slides to its own (handoff.js matchStarts).
    const snap = first ? this.snap : null;
    this.snap = null;
    const sr = rng(4517);
    if (snap) { this.arriveFrom = snap.frame; this.arriveAt = performance.now(); }
    const cases = model.cases;
    this.turn();

    // Where each entry stands on the board, set apart from any it would land
    // on (spread()).
    const knots = model.entries.map((e) => {
      const [kx, ky] = this.flatPolar(e.angle, e.rn);
      return { kx, ky, R: this.R * (0.034 + 0.034 * Math.min(1, Math.max(0, (e.size - 36) / 160))) };
    });
    spread(knots, model.entries, cases, this.cx, this.cy, this.R);
    // Its hill: wider the more is written in it, taller if it is high
    // priority, lower if it has no day.
    const hills = model.entries.map((e, ei) => {
      const k = knots[ei], s = k.R * PIN.width;
      return { u: k.kx - this.cx, v: k.ky - this.cy, s2: 2 * s * s, w: (e.priority === 'high' ? PIN.high : 1) * (e.due == null ? 0.55 : 1), late: e.dayDiff != null && e.dayDiff < 0 };
    });
    // The hills summed at a spot, how much of that is late, and whose hill it mostly is.
    const at = (u, v) => {
      let f = 0, red = 0, top = -1, most = 0;
      for (let j = 0; j < hills.length; j++) {
        const h = hills[j], q = h.w * Math.exp(-((u - h.u) ** 2 + (v - h.v) ** 2) / h.s2);
        f += q; if (h.late) red += q;
        if (q > most) { most = q; top = j; }
      }
      return { f, red, top };
    };

    // The pins: a square grid cut to a disc, so the turning never swings a corner out.
    const reach = this.R * PIN.reach, half = Math.max(10, Math.round(reach / PIN.gap)), N = half * 2 + 1, gap = reach / half;
    const pins = [];
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const u = (i - half) * gap, v = (j - half) * gap, q = Math.hypot(u, v) / reach;
      if (q <= 1) pins.push([u, v, q, i * 0.3 + j * 0.2]);
    }
    const caps = knots.map((k) => dotOf(Math.max(PIN.cap[0], Math.min(PIN.cap[1], k.R * 0.3))));
    const total = pins.length + caps.reduce((t, c) => t + c.length + 1, 0) + 8;
    const g = group(total, ['kind', 'ent', 'own', 'fx', 'fy', 'pz', 'ox', 'oy']);
    g.red = new Uint8Array(total);
    let i = 0;
    // A point of the board at (u, v) from now, lifted z, moved (ox, oy) on the screen.
    const put = (u, v, z, ox, oy, a, sz, k, kind, ent) => {
      const [x, y] = this.onBoard(u, v, z);
      g.fx[i] = u; g.fy[i] = v; g.pz[i] = z; g.ox[i] = ox; g.oy[i] = oy;
      g.hx[i] = x + ox; g.hy[i] = y + oy; g.a[i] = a; g.sz[i] = sz; g.k[i] = k; g.d[i] = dampFor(k);
      g.kind[i] = kind; g.ent[i] = ent; g.own[i] = -1; g.ph[i] = r() * 6.283;
      // The first time, everything unfolds out of a soft puff at the middle.
      // (Arriving from another screen, it is placed below, once every home is known.)
      const puff = first && !snap;
      g.x[i] = puff ? this.cx + (g.hx[i] - this.cx) * 0.12 + gauss(r) * 18 : g.hx[i];
      g.y[i] = puff ? this.by + (g.hy[i] - this.by) * 0.12 + gauss(r) * 18 : g.hy[i];
      i++;
    };
    for (const [u, v, q, ph] of pins) {
      const { f, red, top } = at(u, v);
      const edge = Math.min(1, (1 - q) / 0.16);   // the rim of the board fades out
      put(u, v, this.lift(f), 0, 0, (PIN.a0 + PIN.a1 * Math.min(1, f)) * edge, 1.2 + Math.min(1.2, f), 0.03, 6, -1);
      g.ph[i - 1] = ph;   // pins breathe in a slow wave across the board
      g.red[i - 1] = f > 0.12 && red > f * 0.5 ? 1 : 0;
      g.own[i - 1] = f > 0.12 ? top : -1;
    }
    this.pinN = pins.length;

    this.pos = new Map(); this.flat = new Map(); this.knotR = new Map(); this.entIndex = new Map(); this.lateIds = [];
    const caseIx = new Map(model.cases.map((c, k) => [c.id, k]));
    this.entCase = model.entries.map((en) => caseIx.get(en.caseId) ?? 0);
    // Only a case with open entries gets a pane: case index → its place in the stack, or -1.
    const has = new Set(this.entCase);
    let slot = 0;
    this.paneSlot = model.cases.map((c, k) => (has.has(k) ? slot++ : -1));
    this.paneCount = slot;
    if (this.paneA.length !== model.cases.length) this.paneA = new Float32Array(model.cases.length).fill(1);
    const starts = new Map();
    model.entries.forEach((e, ei) => {
      const h = hills[ei], kr = rng(hash(e.id)), z = this.lift(at(h.u, h.v).f);
      this.flat.set(e.id, [h.u, h.v, z]);
      this.pos.set(e.id, this.onBoard(h.u, h.v, z));
      this.entIndex.set(e.id, ei);
      if (h.late) this.lateIds.push(e.id);
      this.knotR.set(e.id, knots[ei].R);
      starts.set(e.id, [i, caps[ei].length]);
      const dim = e.due == null ? 0.6 : 1;
      // A small dot on its hill's top.
      for (const [dx, dy, al] of caps[ei]) put(h.u, h.v, z, dx, dy, al * (0.9 + 0.1 * kr()) * dim, 1.15, 0.025 + kr() * 0.02, 3, ei);
      put(h.u, h.v, z, 0, 0, 0, 1, 0.05, 4, ei);   // its centre, kept as a point (unseen) for the morph's count
    });
    g.n = i;
    this.cloud = g;
    if (snap) {
      const h = this.field.side / 2, fr = { x0: this.cx - h, y0: this.cy - h, x1: this.cx + h, y1: this.cy + h };
      const { from, extra } = matchStarts(snap, g.n, (j) => [g.hx[j], g.hy[j]], fr);
      for (let j = 0; j < g.n; j++) { g.x[j] = snap.x[from[j]]; g.y[j] = snap.y[from[j]]; }
      // More points came over than the cloud has places for: each of the rest
      // slides to the home beside its place and joins it.
      for (const [q, j] of extra) this.merge(snap.x[q], snap.y[q], j, sr);
    }
    if (keep && !first) {
      /* An entry gone (closed, deleted, out of the filter): its points are the
         makings of whatever is new, and any not needed fly into the nearest
         part of the board and join it. Nothing simply vanishes. */
      const spare = [];
      for (const [id, [s0, n0]] of oldStart) {
        // An entry that stays keeps its first points and its centre; one
        // that shrank has some over. One that went has all of them over.
        const kept = starts.get(id);
        const [q0, q1] = kept ? [s0 + Math.min(n0, kept[1]), s0 + n0 - 1] : [s0, s0 + n0];
        for (let q = q0; q <= q1 && q < old.n; q++) if (old.m[q] >= 0.03) spare.push(q);
      }
      const spr = rng(Date.now() ^ 0x5f3759df);
      for (let q = spare.length - 1; q > 0; q--) { const j = (spr() * (q + 1)) | 0; const t = spare[q]; spare[q] = spare[j]; spare[j] = t; }
      let si = 0;
      for (const [id, [s, n]] of starts) {
        const o = oldStart.get(id);
        if (!o) continue;
        for (let j = 0; j < Math.min(n, o[1]); j++) { g.x[s + j] = old.x[o[0] + j]; g.y[s + j] = old.y[o[0] + j]; g.vx[s + j] = old.vx[o[0] + j]; g.vy[s + j] = old.vy[o[0] + j]; }
        g.x[s + n] = old.x[o[0] + o[1]]; g.y[s + n] = old.y[o[0] + o[1]];
      }
      // The pins stay where they were, and rise or settle into the new hills.
      if (oldPins === this.pinN) for (let j = 0; j < this.pinN; j++) { g.x[j] = old.x[j]; g.y[j] = old.y[j]; g.vx[j] = old.vx[j]; g.vy[j] = old.vy[j]; }
      // A new entry: the sentence that was typed for it becomes it (the one
      // nearest where those points went); any other condenses where it lands.
      const fresh = [...starts.keys()].filter((id) => !oldStart.has(id));
      const p = this.pend;
      let heir = null;
      if (p.n && this.pendTo) {
        let best = Infinity;
        for (const id of fresh) { const [x, y] = this.pos.get(id); const d = Math.hypot(x - this.pendTo[0], y - this.pendTo[1]); if (d < best) { best = d; heir = id; } }
      }
      const cr = rng(Date.now());
      for (const id of fresh) {
        const [s, n] = starts.get(id);
        if (id === heir) {
          for (let j = 0; j <= n; j++) { const q = (j * p.n / (n + 1)) | 0; g.x[s + j] = p.x[q]; g.y[s + j] = p.y[q]; g.vx[s + j] = p.vx[q]; g.vy[s + j] = p.vy[q]; }
          // More letters than the dot has points: the rest fold into it and fade.
          if (p.n > n + 1) {
            for (let q = 0; q < p.n; q++) {
              if (q % Math.ceil(p.n / (p.n - n - 1)) !== 0) continue;
              const t = s + ((cr() * n) | 0);
              this.spawn(p.x[q], p.y[q], p.vx[q], p.vy[q], g.hx[t], g.hy[t], p.k[q], p.a[q], p.sz[q], 0.5 + cr() * 0.5, dampFor(p.k[q]));
            }
          }
        } else {
          for (let j = 0; j <= n; j++) {
            if (si < spare.length) { const q = spare[si++]; g.x[s + j] = old.x[q]; g.y[s + j] = old.y[q]; g.vx[s + j] = old.vx[q] * 0.5; g.vy[s + j] = old.vy[q] * 0.5; }
            else { g.x[s + j] = g.hx[s + j] + gauss(cr) * 34; g.y[s + j] = g.hy[s + j] + gauss(cr) * 34; }
          }
        }
      }
      if (heir != null) { p.n = 0; this.pendTo = null; }
      if (si < spare.length) {
        const near = homesNear(g.n, (j) => [g.hx[j], g.hy[j]], (j) => g.a[j] > 0.03, spr);
        for (; si < spare.length; si++) { const q = spare[si], t = near(old.x[q], old.y[q]); if (t >= 0) this.merge(old.x[q], old.y[q], t, spr); }
      }
    }
    this.entStart = starts;
    this.cloud = g;
  }

  knotOf(id) { return this.pos.get(id) || [this.cx, this.cy]; }
  /** Where an entry's knot is drawn right now (it moves when dragged or re-dated). */
  nodeOf(id) {
    const s = this.entStart?.get(id);
    if (!s) return this.knotOf(id);
    const i = s[0] + s[1];
    return [this.cloud.x[i], this.cloud.y[i]];
  }
  trackSize(id) { return Math.max(26, Math.min(64, (this.knotR.get(id) || 14) * 2 + 12)); }

  /** The entry whose knot is under a point on the field, if any. */
  knotAt(x, y) {
    let best = null, bd = Infinity;
    for (const e of this.model?.entries || []) {
      const [ex, ey] = this.pos.get(e.id);
      const d = Math.hypot(ex - x, ey - y);
      const reach = Math.max(30, (this.knotR.get(e.id) || 14) * 1.2);
      if (d < reach && d < bd) { bd = d; best = e; }
    }
    return best;
  }

  near(x, y, r) {
    const out = [];
    for (const e of this.model?.entries || []) { const [ex, ey] = this.pos.get(e.id); const d = Math.hypot(ex - x, ey - y); if (d <= r) out.push({ e, d, x: ex, y: ey }); }
    return out.sort((a, b) => a.d - b.d);
  }

  /* ---------------------------------- layers --------------------------------- */

  setLayers(on) {
    const t = on ? 1 : 0;
    if (t === this.layersT) return;
    this.layersFrom = this.layersV; this.layersT = t; this.layersAt = performance.now();
    this.hoverId = null;
    if (!on) this.paneHover = -1;
  }

  /** The panes part way out: t1 tips the field back and turns each case's
      slice toward the eye, t2 pulls the panes apart. → what layerProj needs. */
  layerGeom(t1, t2) {
    const cases = this.model?.cases || [];
    const n = Math.max(1, this.paneCount || 0), side = this.field.side;
    const S = 1 - (1 - LAYER.scale) * t1;
    const tilt = LAYER.tilt * t1, cosT = Math.cos(tilt), sinT = Math.sin(tilt);
    const yaw = LAYER.yaw * t1;
    // How tall a pane is on screen, and how much room the stack may take.
    const paneH = side * S * (Math.abs(Math.cos(yaw)) + Math.abs(Math.sin(yaw))) * cosT;
    const room = Math.min(this.h - 120, side * 1.25);
    const gap = n > 1 ? Math.min(side * LAYER.gapMax, Math.max(side * 0.08, (room - paneH) / (n - 1))) : 0;
    const per = cases.map((c, k) => {
      const turn = yaw + (((90 - c.angle) * Math.PI) / 180) * t1;
      return { cs: Math.cos(turn), sn: Math.sin(turn), dy: (Math.max(0, this.paneSlot[k]) - (n - 1) / 2) * gap * t2 };
    });
    return { S, cosT, sinT, D: side * LAYER.persp, yawC: Math.cos(yaw), yawS: Math.sin(yaw), per };
  }

  /** A point of the field (u, v from now) on a pane: turned by (cs, sn), tipped back, lifted by dy. */
  layerProj(G, u, v, cs, sn, dy) {
    const ur = u * cs - v * sn, vr = u * sn + v * cs;
    const p = G.D / (G.D - vr * G.sinT);
    return [this.cx + ur * p * G.S, this.cy + vr * G.cosT * p * G.S + dy];
  }

  /** Once the layers are out: each pane's corners, and where each entry's node sits. */
  layerInfo() {
    if (!this.model || !this.field) return { panes: [], spots: new Map() };
    const G = this.layerGeom(1, 1), h = this.field.side / 2;
    const panes = this.model.cases.map((c, k) => ({
      k, id: c.id, name: c.name, color: c.color,
      quad: [[-h, -h], [h, -h], [h, h], [-h, h]].map(([u, v]) => this.layerProj(G, u, v, G.yawC, G.yawS, G.per[k].dy)),
    })).filter((pn) => this.paneSlot[pn.k] >= 0);   // only cases with open entries
    const spots = new Map();
    this.model.entries.forEach((en, ei) => {
      const at = this.flat.get(en.id); if (!at) return;
      const P = G.per[this.entCase[ei]];
      spots.set(en.id, this.layerProj(G, at[0], at[1], P.cs, P.sn, P.dy));
    });
    return { panes, spots };
  }

  /** The pane under a point (its case index), or -1: of the panes it is in, the one whose middle is nearest. */
  paneAt(x, y, info) {
    let best = -1, bd = Infinity;
    for (const pn of info.panes) {
      if (!inQuad(pn.quad, x, y)) continue;
      const d = Math.abs((pn.quad[0][1] + pn.quad[2][1]) / 2 - y);
      if (d < bd) { bd = d; best = pn.k; }
    }
    return best;
  }

  /* ----------------------------- an entry, opened ---------------------------- */

  /**
   * Zooms into an entry: its knot becomes a cloud of its own, and each step a
   * smaller one around it. → { cx, cy, rd, sats: [{ id, title, x, y, s, done, right }] }
   */
  open(entry, { refresh = false } = {}) {
    clearTimeout(this.closeT);
    this.openEntry = entry;
    const same = this.openId === entry.id && this.zT === 1;
    this.openId = entry.id;
    this.setZ(1);
    this.lens.onT = 0;
    const D = this.dframe;
    const cx = D.cx, cy = D.cy, rd = D.side * 0.2;
    const subs = (entry.subs || []).slice(0, 10);
    const r = rng(hash(entry.id) ^ 0x51ed);
    const g = this.detail;
    const prevN = g.n;
    const main = Math.max(700, Math.min(2100, 500 + entry.title.length * 18 + subs.length * 70));
    const per = subs.length ? Math.min(170, Math.floor((DETAIL_CAP - main) / subs.length)) : 0;
    const ring = subs.length > 6 ? 1.85 : 1.7;
    this.sats = subs.map((s, k) => {
      const a = (-150 + (k * 360) / Math.max(1, subs.length)) * (Math.PI / 180);
      const x = cx + Math.cos(a) * rd * ring, y = cy + Math.sin(a) * rd * ring, sz = Math.max(30, rd * 0.42);
      // Its name goes to the side it fits on: not off the screen, not under the panel.
      const wide = 10 * Math.min(32, s.title.length + 6);
      const lo = D.cx - D.side / 2 + 10, hi = D.cx + D.side / 2 - 10;
      let right = Math.cos(a) >= -0.01;
      if (right && x + sz / 2 + 32 + wide > hi) right = false;
      else if (!right && x - sz / 2 - 32 - wide < lo) right = true;
      return { id: s.id, title: s.title, x, y, s: sz, done: !!s.completed, right };
    });
    for (const s of this.sats) this.satDone.set(s.id, s.done);
    const cl = this.cloud;
    const from = () => { for (let t = 0; t < 6; t++) { const j = (r() * cl.n) | 0; if (cl.kind[j] !== 0) return [cl.x[j], cl.y[j]]; } return [this.cx + gauss(r) * this.R * 0.5, this.cy + gauss(r) * this.R * 0.5]; };
    let i = 0;
    const put = (tx, ty, a, sz, sat) => {
      g.tx[i] = tx; g.ty[i] = ty; g.a[i] = a; g.sz[i] = sz; g.sat[i] = sat;
      // Soft, unhurried springs, each a little different, so the cloud gathers
      // rather than snaps; damped so nothing overshoots.
      g.k[i] = 0.008 + r() * 0.026; g.d[i] = dampFor(g.k[i]); g.ph[i] = r() * 6.283;
      if (!(refresh || same) || i >= prevN) { const [fx, fy] = from(); g.x[i] = g.ox[i] = fx; g.y[i] = g.oy[i] = fy; g.vx[i] = 0; g.vy[i] = 0; }
      i++;
    };
    for (let j = 0; j < main; j++) {
      const dx = gauss(r) * rd * 0.42, dy = gauss(r) * rd * 0.42;
      const d = Math.hypot(dx, dy) / (rd * 0.42);
      put(cx + dx, cy + dy, Math.max(0.08, (1.05 - d * 0.38) * (0.4 + r() * 0.6)), 0.8 + r() * 1.1, -1);
    }
    this.sats.forEach((s, k) => {
      for (let j = 0; j < per; j++) {
        const dx = gauss(r) * s.s * 0.26, dy = gauss(r) * s.s * 0.26;
        const d = Math.hypot(dx, dy) / (s.s * 0.26);
        put(s.x + dx, s.y + dy, Math.max(0.1, (1.05 - d * 0.4) * (0.45 + r() * 0.55)), 0.8 + r() * 0.9, k);
      }
    });
    g.n = i;
    return { cx, cy, rd, sats: this.sats.map((s) => ({ ...s })) };
  }

  setSatDone(id, done) { this.satDone.set(id, !!done); }

  satAt(x, y) {
    for (const s of this.sats) if (Math.hypot(s.x - x, s.y - y) < Math.max(34, s.s * 0.8)) return s;
    return null;
  }

  close() {
    this.setZ(0);
    clearTimeout(this.closeT);
    this.closeT = setTimeout(() => { if (this.zT === 0) { this.detail.n = 0; this.openId = null; this.openEntry = null; this.sats = []; } }, 900);
  }

  setZ(target) {
    if (this.zT === target) return;
    this.zFrom = this.z; this.zT = target; this.zAt = performance.now();
  }

  /* -------------------------------- letting go ------------------------------- */

  spawn(x, y, vx, vy, hx, hy, k, a, sz, life, d = 0.93) {
    const f = this.free, i = this.freeAt;
    this.freeAt = (i + 1) % FREE_CAP;
    if (f.n < FREE_CAP) f.n++;
    f.x[i] = x; f.y[i] = y; f.vx[i] = vx; f.vy[i] = vy; f.hx[i] = hx; f.hy[i] = hy; f.k[i] = k; f.d[i] = d; f.a[i] = a; f.sz[i] = sz; f.life[i] = life;
  }

  /* A point with no place of its own in the cloud: it flies to home t, takes
     on that point's brightness and size, and fades only once it is there, so
     it joins the picture instead of vanishing out of it. */
  merge(x, y, t, r) {
    const g = this.cloud, k = 0.03 + r() * 0.02;
    // Landed (within a few px) by ~0.56s; the fade starts at 0.65s at the earliest.
    this.spawn(x, y, 0, 0, g.hx[t], g.hy[t], k, g.a[t], g.sz[t], 1.25 + r() * 0.5, dampFor(k));
  }

  /** The opened entry breaks up and drifts off (it is done). */
  burst() {
    const g = this.detail; const r = rng(Date.now());
    for (let i = 0; i < g.n; i += 2) this.spawn(g.x[i], g.y[i], (r() - 0.5) * 4, -(1 + r() * 5), g.x[i] + (r() - 0.5) * 200, g.y[i] - 80 - r() * 260, 0.006 + r() * 0.012, g.a[i], g.sz[i], 0.8 + r() * 0.9);
    g.n = 0;
  }

  /**
   * A new sentence: its letters, as points (one per inked pixel, from the
   * view), come loose left to right and gather where the entry will sit. They
   * wait there as a knot; when the entry arrives in the model (setModel) they
   * become its points, so what was typed is what lands.
   */
  gather(points, to) {
    const r = rng(Date.now()), p = this.pend, sg = 9 * (this.R / 400);
    this.letPendGo();
    let x0 = Infinity, x1 = -Infinity;
    for (const [x] of points) { if (x < x0) x0 = x; if (x > x1) x1 = x; }
    const span = Math.max(1, x1 - x0);
    p.n = Math.min(PEND_CAP, points.length);
    for (let i = 0; i < p.n; i++) {
      const [x, y] = points[i], k = 0.008 + r() * 0.012;
      p.x[i] = x; p.y[i] = y; p.vx[i] = 0; p.vy[i] = 0;
      p.hx[i] = to[0] + gauss(r) * sg * 1.1; p.hy[i] = to[1] + gauss(r) * sg;
      p.k[i] = k; p.d[i] = Math.min(0.94, dampFor(k) + 0.07);
      p.a[i] = 0.55 + r() * 0.4; p.sz[i] = 0.9 + r() * 0.7; p.ph[i] = r() * 6.283;
      // Left to right, the way it was read, with a little scatter.
      p.delay[i] = 0.06 + ((x - x0) / span) * 0.32 + r() * 0.06;
    }
    this.pendTo = to; this.pendAt = performance.now();
  }

  /** The sentence did not land (it could not be saved): its points go back to where it was typed and fade. */
  ungather(rect) {
    const p = this.pend, r = rng(Date.now());
    for (let i = 0; i < p.n; i++) this.spawn(p.x[i], p.y[i], 0, 0, rect.x0 + r() * (rect.x1 - rect.x0), rect.y0 + r() * (rect.y1 - rect.y0), 0.01 + r() * 0.01, p.a[i], p.sz[i], 0.6 + r() * 0.5);
    p.n = 0; this.pendTo = null;
  }

  /** Points waiting for an entry that never came: they settle into the cloud and fade. */
  letPendGo() {
    const p = this.pend, r = rng(Date.now());
    for (let i = 0; i < p.n; i++) this.spawn(p.x[i], p.y[i], p.vx[i], p.vy[i], p.hx[i] + gauss(r) * 6, p.hy[i] + gauss(r) * 6, 0.01, p.a[i], p.sz[i], 0.5 + r() * 0.6);
    p.n = 0; this.pendTo = null;
  }

  /* ---------------------------------- modes --------------------------------- */

  setLook(on, x, y) {
    if (on) { this.lens.x = x; this.lens.y = y; this.lens.onT = 1; this.cloudDimT = 0.62; }
    else { this.lens.onT = 0; this.cloudDimT = 1; this.lensTrack = []; }
  }
  moveLens(x, y) { this.lens.x = x; this.lens.y = y; }

  /* ---------------------------------- frame --------------------------------- */

  loop(now) {
    this.raf = requestAnimationFrame(this.loop);
    this.frame(now);
    this.onFrame?.();
  }

  frame(now) {
    const ctx = this.ctx; const T = (now - this.t0) / 1000;
    const amp = this.calm ? 0 : 1;
    // Opening and closing run on a clock: quick off the mark, then a long settle.
    const el = now - this.zAt;
    this.z = this.zFrom + (this.zT - this.zFrom) * easeOut(Math.min(1, el / ZOOM_MS));
    const e = this.z;
    // Layers, on their own clock; the panes not under the mouse step back.
    const lp = this.layersFrom + (this.layersT - this.layersFrom) * ease(Math.min(1, (now - this.layersAt) / LAYER.ms));
    this.layersV = lp;
    const lay = lp > 0.001 && this.model ? this.layerGeom(ease(Math.min(1, lp / 0.6)), ease(Math.max(0, (lp - 0.35) / 0.65))) : null;
    this.lay = lay;
    for (let k = 0; k < this.paneA.length; k++) this.paneA[k] += ((this.paneHover < 0 || this.paneHover === k ? 1 : 0.18) - this.paneA[k]) * 0.14;
    this.cloudDim += (this.cloudDimT - this.cloudDim) * 0.12;
    this.lens.on += (this.lens.onT - this.lens.on) * 0.18;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = BG; ctx.fillRect(0, 0, this.w, this.h);

    this.drawFrame(ctx, this.frameNow(), e);

    const L = this.lens;
    const drag = this.drag;
    const dragEi = drag ? this.entIndex.get(drag.id) : -2;
    const fadeCloud = 1 - 0.9 * e;
    const opening = e > 0.0005 && this.openId != null;
    const openEi = this.openId != null ? this.entIndex.get(this.openId) : -2;
    // Hover: the knot rises a few pixels and brightens; everything else dims slightly.
    const hEi = this.hoverId != null && !drag && !opening ? (this.entIndex.get(this.hoverId) ?? -2) : -2;
    if (hEi >= 0) this.hoverEi = hEi;
    this.hover += ((hEi >= 0 ? 1 : 0) - this.hover) * 0.16;
    const hv = this.hover > 0.005 ? this.hover : 0, hiEi = this.hoverEi;

    // The board, turned as it is now.
    this.turn(now);
    const g = this.cloud;
    const bl = lay ? ease(lp) : 0;   // how far the entries have gone over to their panes
    const S = this.bs, yc = this.yc, ys = this.ys, cT = this.tc, sT = this.ts, tip = 1 - this.flatV, bx = this.cx, by = this.by, rim = this.R * PIN.reach;
    for (let i = 0; i < g.n; i++) {
      const kind = g.kind[i], ent = g.ent[i], u = g.fx[i], v = g.fy[i], ox = g.ox[i], oy = g.oy[i];
      const depth = u * ys + v * yc;   // toward the eye
      // A pin breathes with its neighbours, in a slow wave across the board.
      const z = kind === 6 ? g.pz[i] * (1 + 0.06 * amp * Math.sin(T * 0.8 + g.ph[i])) : g.pz[i];
      let tx = bx + (u * yc - v * ys) * S + ox, ty = by + (depth * cT - z * sT) * S + oy;
      // The board carries its points: a turn or a tip moves them with it at once, and the spring takes up only the rest.
      g.x[i] += tx - g.hx[i]; g.y[i] += ty - g.hy[i];
      g.hx[i] = tx; g.hy[i] = ty;   // its home as it is now (merge() and the next screen read it)
      let pk = -1;
      if (ent >= 0) {
        // An entry's points sway together, so its dot keeps its shape.
        const ph = ent * 1.7;
        tx += Math.sin(T * 0.5 + ph) * 0.9 * amp; ty += Math.cos(T * 0.42 + ph * 1.3) * 0.9 * amp;
        if (drag && ent === dragEi) { tx += drag.dx; ty += drag.dy; }
        if (hv && ent === hiEi) ty -= 4 * hv;
        // Layers: off the board and onto its case's pane.
        if (lay) {
          pk = this.entCase[ent] ?? -1;
          if (pk >= 0) { const P = lay.per[pk]; const [lx, ly] = this.layerProj(lay, u + ox, v + oy, P.cs, P.sn, P.dy); tx += (lx - tx) * bl; ty += (ly - ty) * bl; }
        }
      }
      g.vx[i] = g.vx[i] * g.d[i] + (tx - g.x[i]) * g.k[i]; g.vy[i] = g.vy[i] * g.d[i] + (ty - g.y[i]) * g.k[i];
      g.x[i] += g.vx[i]; g.y[i] += g.vy[i];
      let a = g.a[i] * this.cloudDim;
      if (kind === 6) a *= 1 - 0.22 * tip * (1 - Math.max(0, Math.min(1, (depth / rim + 1) / 2)));   // tipped back, the near side a little brighter
      // Hover: the dot brightens, its own hill stays as it is, the rest steps back.
      if (hv) a = ent >= 0 && ent === hiEi ? Math.min(1, a + (Math.min(1, a * 1.6 + 0.12) - a) * hv) : kind === 6 && g.own[i] === hiEi ? a : a * (1 - HOVER_DIM * hv);
      if (L.on > 0.01) { const d = Math.hypot(g.x[i] - L.x, g.y[i] - L.y); if (d < L.r) a = a + (g.a[i] - a) * L.on; }
      // While an entry is open the board thins to a faint ground; its own dot goes entirely.
      if (opening) a *= ent >= 0 && ent === openEi ? 1 - e : fadeCloud;
      // The panes carry only the entries.
      if (lay) a *= kind === 6 ? 1 - lp : pk >= 0 ? 1 - (1 - this.paneA[pk]) * lp : 1;
      g.m[i] = a;
    }
    // Where each entry's hilltop is now: its tracker, its name and the mouse go by it.
    for (const [id, f] of this.flat) { const q = this.pos.get(id); q[0] = bx + (f[0] * yc - f[1] * ys) * S; q[1] = by + ((f[0] * ys + f[1] * yc) * cT - f[2] * sT) * S; }

    // The opened entry.
    const dg = this.detail;
    if (dg.n) {
      for (let i = 0; i < dg.n; i++) {
        let tx, ty;
        if (this.zT === 0) { tx = dg.ox[i]; ty = dg.oy[i]; }
        else { tx = dg.tx[i] + Math.sin(T * 0.6 + dg.ph[i]) * 0.9 * amp; ty = dg.ty[i] + Math.cos(T * 0.5 + dg.ph[i]) * 0.9 * amp; }
        dg.vx[i] = dg.vx[i] * dg.d[i] + (tx - dg.x[i]) * dg.k[i]; dg.vy[i] = dg.vy[i] * dg.d[i] + (ty - dg.y[i]) * dg.k[i];
        dg.x[i] += dg.vx[i]; dg.y[i] += dg.vy[i];
        let a = dg.a[i] * e;
        if (dg.sat[i] >= 0) { const s = this.sats[dg.sat[i]]; if (s && this.satDone.get(s.id)) a *= 0.32; }
        dg.m[i] = a;
      }
    }

    // What has been let go.
    const f = this.free; const dt = 1 / 60;
    let alive = 0;
    for (let i = 0; i < f.n; i++) {
      if (f.life[i] <= 0) { f.m[i] = 0; continue; }
      alive++;
      f.vx[i] = f.vx[i] * f.d[i] + (f.hx[i] - f.x[i]) * f.k[i]; f.vy[i] = f.vy[i] * f.d[i] + (f.hy[i] - f.y[i]) * f.k[i];
      f.x[i] += f.vx[i]; f.y[i] += f.vy[i];
      f.life[i] = Math.max(0, f.life[i] - dt);
      f.m[i] = f.a[i] * Math.min(1, f.life[i] / 0.6);
    }
    if (f.n && !alive) { f.n = 0; this.freeAt = 0; }

    // A sentence on its way in.
    const p = this.pend;
    if (p.n) {
      const since = (now - this.pendAt) / 1000;
      if (since * 1000 > PEND_MS) this.letPendGo();
      for (let i = 0; i < p.n; i++) {
        const go = since > p.delay[i];
        // Still a letter: a breath of shimmer in place. Then off to the knot.
        const tx = go ? p.hx[i] + Math.sin(T * 0.6 + p.ph[i]) * 0.9 * amp : p.x[i], ty = go ? p.hy[i] + Math.cos(T * 0.5 + p.ph[i]) * 0.9 * amp : p.y[i];
        if (go) {
          p.vx[i] = p.vx[i] * p.d[i] + (tx - p.x[i]) * p.k[i]; p.vy[i] = p.vy[i] * p.d[i] + (ty - p.y[i]) * p.k[i];
          p.x[i] += p.vx[i]; p.y[i] += p.vy[i];
        }
        // Lifted off the line as it leaves, so the words read for a moment as points.
        p.m[i] = p.a[i] * this.cloudDim * (go ? 1 : 0.85 + 0.15 * Math.sin(T * 9 + p.ph[i]));
      }
    }

    // Points: one path per opacity band; the pins of a late hill in red.
    for (const grp of [g, f, dg, p]) for (let i = 0; i < grp.n; i++) grp.band[i] = grp.m[i] < 0.03 ? 255 : Math.min(BANDS - 1, Math.floor(grp.m[i] * BANDS));
    for (let i = 0; i < this.pinN; i++) if (g.red[i] && g.band[i] !== 255) g.band[i] += BANDS;
    for (let pass = 0; pass < 2; pass++) {
      ctx.fillStyle = pass ? LATE : INK;
      const end = pass ? this.pinN : g.n;
      for (let b = 0; b < BANDS; b++) {
        ctx.globalAlpha = (b + 0.6) / BANDS;
        ctx.beginPath();
        const want = b + pass * BANDS;
        for (let i = 0; i < end; i++) {
          if (g.band[i] !== want) continue;
          const s = g.sz[i];
          ctx.rect(g.x[i] - s / 2, g.y[i] - s / 2, s, s);
        }
        if (!pass) for (const grp of [f, dg, p]) for (let i = 0; i < grp.n; i++) { if (grp.band[i] !== b) continue; const s = grp.sz[i]; ctx.rect(grp.x[i] - s / 2, grp.y[i] - s / 2, s, s); }
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;

    this.drawMarks(ctx, e);
  }

  /* The square border: hairline, rulers on all four sides, crosshairs. Arriving
     from another screen it grows out of that screen's frame. */
  drawFrame(ctx, fr, e) {
    const h = fr.side / 2;
    let x0 = fr.cx - h, x1 = fr.cx + h, y0 = fr.cy - h, y1 = fr.cy + h;
    if (this.arriveFrom) {
      const t = easeOut(Math.min(1, (performance.now() - this.arriveAt) / ARRIVE_MS)), A = this.arriveFrom;
      x0 = lerp(A.x0, x0, t); x1 = lerp(A.x1, x1, t); y0 = lerp(A.y0, y0, t); y1 = lerp(A.y1, y1, t);
      this.arriveT = t;
      if (t >= 1) this.arriveFrom = null;
    } else this.arriveT = 1;
    // The square and the rings give way to the panes.
    const flat = 1 - this.layersV;
    if (flat > 0.01) ruledRect(ctx, x0, y0, x1, y1, flat, { boxA: 0.12, ticks: false, cross: false, corners: 0.3 });   // a faint square, its corners stronger
    if (this.lay) this.drawPanes(ctx);
    // Time rings, lying on the board, and the now cross at its middle, in the field only.
    const ringA = (1 - e) * (this.rings ? 1 : 0) * (1 - HOVER_DIM * this.hover) * flat;
    if (ringA > 0.02) {
      ctx.setLineDash([1.4, 4]);
      ctx.strokeStyle = `rgba(236,236,232,${0.32 * ringA})`;
      for (const rn of this.ringRn) { const r = rn * this.R * this.bs; ctx.beginPath(); ctx.ellipse(this.cx, this.by, r, r * this.tc, 0, 0, 6.283); ctx.stroke(); }
      ctx.setLineDash([]);
    }
    if (e < 0.98) {
      const X = this.cx, Y = this.by;
      ctx.strokeStyle = `rgba(236,236,232,${0.5 * (1 - e) * flat})`;
      ctx.beginPath(); ctx.moveTo(X - 6, Y); ctx.lineTo(X + 6, Y); ctx.moveTo(X, Y - 4); ctx.lineTo(X, Y + 4); ctx.stroke();
    }
  }

  /* Each case's pane, bordered like the flat field's square: a faint line
     with stronger corners, all in the pane's own plane. Brighter while the
     mouse is on it. */
  drawPanes(ctx) {
    const G = this.lay, h = this.field.side / 2, lp = this.layersV;
    const L = Math.min(28, h / 3);   // a corner's arms, in the pane's own units
    ctx.lineWidth = 1;
    this.model.cases.forEach((c, k) => {
      if (this.paneSlot[k] < 0) return;   // no open entries, no pane
      const dy = G.per[k].dy;
      const P = (u, v) => this.layerProj(G, u, v, G.yawC, G.yawS, dy);
      const on = this.paneHover === k ? 1 : 0, a = lp * this.paneA[k];
      const corners = [[-h, -h], [h, -h], [h, h], [-h, h]];
      const q = corners.map(([u, v]) => P(u, v));
      ctx.beginPath(); q.forEach(([x, y], j) => (j ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath();
      if (on) { ctx.globalAlpha = a * 0.025; ctx.fillStyle = INK; ctx.fill(); }
      ctx.globalAlpha = a * (0.12 + 0.18 * on); ctx.strokeStyle = INK; ctx.stroke();
      ctx.globalAlpha = a * (0.3 + 0.45 * on);
      ctx.beginPath();
      for (const [u, v] of corners) {
        const su = -Math.sign(u), sv = -Math.sign(v);   // the arms run in along both edges
        const [x0, y0] = P(u + su * L, v), [x1, y1] = P(u, v), [x2, y2] = P(u, v + sv * L);
        ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.lineTo(x2, y2);
      }
      ctx.stroke();
    });
    ctx.globalAlpha = 1;
  }

  /* Layers: a stem up from every node to its flag, and trackers on the nodes of the pane under the mouse. */
  drawFlags(ctx, e) {
    const a0 = Math.max(0, (this.layersV - 0.75) / 0.25) * (1 - e);
    if (a0 < 0.02) return;
    ctx.lineWidth = 1;
    this.model.entries.forEach((en, ei) => {
      const k = this.entCase[ei], [x, y] = this.nodeOf(en.id), pa = this.paneA[k] ?? 1;
      const top = this.flagTop.get(en.id);
      if (top != null && top < y - 6 && this.paneHover === k) {
        ctx.strokeStyle = `rgba(236,236,232,${0.45 * a0 * pa})`;
        ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, y - 5); ctx.lineTo(Math.round(x) + 0.5, top); ctx.stroke();
      }
      if (this.paneHover === k) {
        ctx.strokeStyle = `rgba(236,236,232,${0.9 * a0})`;
        bracket(ctx, x - 10, y - 8, 20, 16, 5);
      }
    });
  }

  /* Trackers, the lines between them, the lens, the ghost of a new entry, the opened entry's steps. */
  drawMarks(ctx, e) {
    // Arriving from another screen, the marks wait for their points to land.
    const fieldA = (1 - e) * Math.max(0, Math.min(1, ((this.arriveT ?? 1) - 0.55) / 0.45)) * (1 - this.layersV);   // no field marks on the panes
    if (this.lay && this.layersV > 0.5 && e < 0.5) this.drawFlags(ctx, e);
    const L = this.lens;
    ctx.lineWidth = 1;
    if (fieldA > 0.02) {
      // Links only between tracked entries of the same case: each to the next
      // of its case in the tracked order, clipped at their brackets.
      const tr = this.tracked.filter((id) => this.pos.has(id));
      const lastOf = new Map(), pairs = [];
      for (const id of tr) {
        const c = this.model.entries[this.entIndex.get(id)]?.caseId;
        if (lastOf.has(c)) pairs.push([lastOf.get(c), id]);
        lastOf.set(c, id);
      }
      // While a knot is hovered, everything but it steps well back.
      const hk = this.hover > 0.005 ? this.model?.entries[this.hoverEi]?.id : null;
      const back = 1 - HOVER_DIM * (hk != null ? this.hover : 0);
      ctx.strokeStyle = `rgba(236,236,232,${0.32 * fieldA * back})`;
      ctx.beginPath();
      for (const [pa, pb] of pairs) {
        const [ax, ay] = this.nodeOf(pa), [bx, by] = this.nodeOf(pb);
        const d = Math.hypot(bx - ax, by - ay); if (d < 1) continue;
        const ua = (this.trackSize(pa) / 2 + 4) / d, ub = (this.trackSize(pb) / 2 + 4) / d;
        if (ua + ub >= 1) continue;
        ctx.moveTo(ax + (bx - ax) * ua, ay + (by - ay) * ua); ctx.lineTo(bx - (bx - ax) * ub, by - (by - ay) * ub);
      }
      ctx.stroke();
      // Brackets and leaders. A hovered knot that is not tracked shows its own
      // while the mouse is on it, fading with the hover.
      const peek = hk != null && this.hover > 0.02 && !tr.includes(hk);
      for (const id of peek ? [...tr, hk] : tr) {
        ctx.strokeStyle = `rgba(236,236,232,${(id === hk ? (peek ? this.hover : 1) : 0.92 * back) * fieldA})`;
        const [x, y] = this.nodeOf(id); const s = this.trackSize(id);
        bracket(ctx, x - s / 2, y - s / 2, s, s, 7);
        const right = this.leaderRight(id);
        const sx = right ? x + s / 2 : x - s / 2, sy = y - s / 2;
        const ly = sy - 18 + (this.labelDy.get(id) || 0);
        ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(sx + (right ? 16 : -16), ly); const lx = 30 + (this.labelDx.get(id) || 0);
        ctx.lineTo(sx + (right ? lx : -lx), ly); ctx.stroke();
      }
      // A late entry carries one red dot.
      ctx.fillStyle = LATE;
      for (const id of this.lateIds) { const [x, y] = this.nodeOf(id); const s = this.trackSize(id); ctx.globalAlpha = fieldA * (id === hk ? 1 : back); ctx.beginPath(); ctx.arc(x - s / 2 - 6, y + s / 2 + 2, 2.4, 0, 6.283); ctx.fill(); }
      ctx.globalAlpha = 1;
      // The lens.
      if (L.on > 0.02) {
        ctx.strokeStyle = `rgba(236,236,232,${0.5 * L.on})`;
        ctx.beginPath(); ctx.arc(L.x, L.y, L.r, 0, 6.283); ctx.stroke();
        ctx.strokeStyle = `rgba(236,236,232,${0.4 * L.on})`;
        ctx.beginPath();
        for (let i = 0; i < 72; i++) { const a = (i / 72) * 6.283, len = i % 6 === 0 ? 9 : 4; ctx.moveTo(L.x + Math.cos(a) * L.r, L.y + Math.sin(a) * L.r); ctx.lineTo(L.x + Math.cos(a) * (L.r + len), L.y + Math.sin(a) * (L.r + len)); }
        ctx.stroke();
        ctx.fillStyle = `rgba(236,236,232,${0.06 * L.on})`; ctx.strokeStyle = `rgba(236,236,232,${0.35 * L.on})`;
        ctx.beginPath(); ctx.arc(L.x, L.y, 22, 0, 6.283); ctx.fill(); ctx.stroke();
        ctx.strokeStyle = `rgba(236,236,232,${0.9 * L.on})`;
        for (const t of this.lensTrack) bracket(ctx, t.x - t.s / 2, t.y - t.s / 2, t.s, t.s, 6);
      }
      // Dragging an entry toward a day.
      if (this.drag?.to) {
        const [x, y] = this.nodeOf(this.drag.id);
        ctx.setLineDash([2, 4]); ctx.strokeStyle = 'rgba(236,236,232,0.55)';
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(this.drag.to[0], this.drag.to[1]); ctx.stroke(); ctx.setLineDash([]);
      }
      // Where a new entry will land.
      if (this.ghost) {
        const { deg, rn, from } = this.ghost, [x, y] = this.polar(deg, rn);   // it turns with the board
        ctx.setLineDash([2, 4]); ctx.strokeStyle = 'rgba(236,236,232,0.45)';
        ctx.beginPath(); ctx.moveTo(from[0], from[1]); ctx.lineTo(x, y + 20); ctx.stroke(); ctx.setLineDash([]);
        ctx.strokeStyle = 'rgba(236,236,232,0.85)';
        bracket(ctx, x - 20, y - 20, 40, 40, 7);
      }
    }
    // The opened entry's steps.
    if (e > 0.6 && this.sats.length && this.zT === 1) {
      const a = (e - 0.6) / 0.4;
      for (const s of this.sats) {
        const done = this.satDone.get(s.id);
        ctx.strokeStyle = `rgba(236,236,232,${(done ? 0.4 : 0.9) * a})`;
        bracket(ctx, s.x - s.s / 2, s.y - s.s / 2, s.s, s.s, 7);
        const sx = s.right ? s.x + s.s / 2 : s.x - s.s / 2, sy = s.y - s.s / 2;
        ctx.strokeStyle = `rgba(236,236,232,${0.5 * a})`;
        ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(sx + (s.right ? 14 : -14), sy - 16); ctx.lineTo(sx + (s.right ? 28 : -28), sy - 16); ctx.stroke();
      }
    }
  }

  /** Trackers on the right half of the cloud name to the right, and the left half to the left. */
  leaderRight(id) { if (this.labelSide.has(id)) return this.labelSide.get(id); const [x] = this.knotOf(id); return x >= this.cx - 4; }
}

/** A frame: a hairline box (as bright as boxA), L-shaped corners over it as
    bright as corners (if given), rulers on all four sides unless ticks is false,
    and crosshairs at the corners unless cross is false. */
export function ruledRect(ctx, x0, y0, x1, y1, alpha = 1, { boxA = 0.09, ticks = true, cross = true, corners = 0 } = {}) {
  const W = x1 - x0, H = y1 - y0;
  ctx.lineWidth = 1;
  ctx.strokeStyle = `rgba(236,236,232,${boxA * alpha})`;
  ctx.beginPath(); ctx.rect(Math.round(x0) + 0.5, Math.round(y0) + 0.5, Math.round(W), Math.round(H)); ctx.stroke();
  if (corners) {
    ctx.strokeStyle = `rgba(236,236,232,${corners * alpha})`;
    bracket(ctx, Math.round(x0) + 0.5, Math.round(y0) + 0.5, Math.round(W), Math.round(H), Math.min(18, W / 6));
  }
  if (!ticks) return;
  ctx.strokeStyle = `rgba(236,236,232,${0.3 * alpha})`;
  ctx.beginPath();
  const nx = Math.max(8, Math.round(W / 12)), ny = Math.max(8, Math.round(H / 12));
  for (let i = 0; i <= nx; i++) {
    const len = i % 4 === 0 ? 8 : 4, x = Math.round(x0 + (i / nx) * W) + 0.5;
    ctx.moveTo(x, y0); ctx.lineTo(x, y0 - len); ctx.moveTo(x, y1); ctx.lineTo(x, y1 + len);
  }
  for (let i = 0; i <= ny; i++) {
    const len = i % 4 === 0 ? 8 : 4, y = Math.round(y0 + (i / ny) * H) + 0.5;
    ctx.moveTo(x0, y); ctx.lineTo(x0 - len, y); ctx.moveTo(x1, y); ctx.lineTo(x1 + len, y);
  }
  ctx.stroke();
  if (!cross) return;
  ctx.strokeStyle = `rgba(236,236,232,${0.6 * alpha})`;
  ctx.beginPath();
  for (const [cx, cy] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) {
    const X = Math.round(cx) + 0.5, Y = Math.round(cy) + 0.5;
    ctx.moveTo(X - 14, Y); ctx.lineTo(X + 14, Y); ctx.moveTo(X, Y - 14); ctx.lineTo(X, Y + 14);
  }
  ctx.stroke();
}

function bracket(ctx, x, y, w, h, l) {
  ctx.beginPath();
  ctx.moveTo(x, y + l); ctx.lineTo(x, y); ctx.lineTo(x + l, y);
  ctx.moveTo(x + w - l, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + l);
  ctx.moveTo(x + w, y + h - l); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w - l, y + h);
  ctx.moveTo(x + l, y + h); ctx.lineTo(x, y + h); ctx.lineTo(x, y + h - l);
  ctx.stroke();
}
