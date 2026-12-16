/**
 * engine.js — the cloud, drawn on a canvas.
 *
 * The field: a square frame with rulers and crosshairs; inside it the archive
 * as one cloud of points. The middle is now, the distance out is time until
 * due, the direction is the case. Every entry is a knot of points, bigger the
 * more is written in it. Chosen entries carry trackers (corner brackets, a
 * leader to their name, a line to the next one).
 *
 * Opening an entry leaves the frame where it is: the field thins away while
 * its points come together, in the same square, into the entry's own cloud,
 * with its steps as smaller clouds around it. Closing lets them go back.
 *
 * Groups of points, each a set of typed arrays:
 *   cloud   the archive: the entries (nuclei) and the lines between them
 *   detail  the opened entry and its steps
 *   free    a new sentence streaming in, a finished entry breaking up
 * Every point springs toward a home with damping set from its stiffness, so
 * it arrives without overshooting (critically damped, near enough).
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

/* A line of points: a link between two entries. Links within a case are
   bright; those that join the cases into one web are dimmer. */
// Every link alike, within a case or across: points per px along it, and how bright.
const LINE = { per: 1.7, a: 0.8, crossPer: 1.7, crossA: 0.8 };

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

/** A straight line from A to B, in the same shape as a curve (its bend at its middle). */
function straight(A, B) {
  return { ax: A[0], ay: A[1], bx: B[0], by: B[1], cx: (A[0] + B[0]) / 2, cy: (A[1] + B[1]) / 2, len: Math.hypot(B[0] - A[0], B[1] - A[1]) };
}
const onCurve = (c, u) => { const w = 1 - u; return [w * w * c.ax + 2 * w * u * c.cx + u * u * c.bx, w * w * c.ay + 2 * w * u * c.cy + u * u * c.by]; };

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

/* The web: entries of one case joined nearest first (a tree, bright), and
   every entry joined to its nearest few of any case (faint), so no entry
   stands alone. Each link starts just outside the dots it joins. */
const WEB_NEAR = 3;
function webLinks(entries, knots) {
  const caseOf = (i) => entries[i].caseId ?? entries[i].caseName;
  const dist = (a, b) => Math.hypot(knots[a].kx - knots[b].kx, knots[a].ky - knots[b].ky);
  const pairs = new Map();
  const add = (a, b, same) => { const k = a < b ? a + ',' + b : b + ',' + a; const had = pairs.get(k); if (!had || (same && !had.same)) pairs.set(k, { a: Math.min(a, b), b: Math.max(a, b), same }); };
  const by = new Map();
  entries.forEach((e, i) => { const k = caseOf(i); if (!by.has(k)) by.set(k, []); by.get(k).push(i); });
  for (const ids of by.values()) {
    const inT = [ids[0]], rest = new Set(ids.slice(1));
    while (rest.size) {
      let best = null;
      for (const a of inT) for (const b of rest) { const d = dist(a, b); if (!best || d < best[2]) best = [a, b, d]; }
      rest.delete(best[1]); inT.push(best[1]);
      add(best[0], best[1], true);
    }
  }
  for (let i = 0; i < entries.length; i++) {
    const near = entries.map((_, j) => j).filter((j) => j !== i).sort((p, q) => dist(i, p) - dist(i, q)).slice(0, WEB_NEAR);
    for (const j of near) add(i, j, caseOf(i) === caseOf(j));
  }
  // Everything in one web: where the links so far leave separate groups, the
  // shortest gap between two groups is bridged, until there is only one.
  const root = entries.map((_, i) => i);
  const find = (i) => { while (root[i] !== i) i = root[i] = root[root[i]]; return i; };
  for (const { a, b } of pairs.values()) root[find(a)] = find(b);
  const gaps = [];
  for (let i = 0; i < entries.length; i++) for (let j = i + 1; j < entries.length; j++) gaps.push([i, j, dist(i, j)]);
  gaps.sort((p, q) => p[2] - q[2]);
  for (const [i, j] of gaps) {
    const ri = find(i), rj = find(j);
    if (ri === rj) continue;
    root[ri] = rj;
    add(i, j, caseOf(i) === caseOf(j));
  }
  const out = [];
  for (const { a, b, same } of pairs.values()) {
    const A = knots[a], B = knots[b], d = dist(a, b);
    const ta = A.dot + 2, tb = B.dot + 2;
    if (d < ta + tb + 3) continue;   // touching: nothing to draw between them
    const ux = (B.kx - A.kx) / d, uy = (B.ky - A.ky) / d;
    out.push({ ...straight([A.kx + ux * ta, A.ky + uy * ta], [B.kx - ux * tb, B.ky - uy * tb]), a, b, same });
  }
  return out;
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
    if (this.model) this.setModel(this.model, { keep: false });
    if (this.openId != null && this.openEntry && this.zT === 1) this.open(this.openEntry, { refresh: true });
  }

  polar(deg, rn) {
    const a = (deg * Math.PI) / 180;
    return [this.cx + Math.cos(a) * rn * this.R, this.cy + Math.sin(a) * rn * this.R];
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
    this.model = model;
    const r = rng(11);
    // Arriving from another screen of points: every point starts at the
    // matching place in it and slides to its own (handoff.js matchStarts).
    const snap = first ? this.snap : null;
    this.snap = null;
    const sr = rng(4517);
    if (snap) { this.arriveFrom = snap.frame; this.arriveAt = performance.now(); }
    const cases = model.cases;

    // Nothing but the entries and the lines between them: no dust.
    // Each entry is a dot (above), a little wider the bigger it
    // is, set apart from any it would land on (spread()).
    const knots = model.entries.map((e) => {
      const [kx, ky] = this.polar(e.angle, e.rn);
      return { kx, ky, R: this.R * (0.034 + 0.034 * Math.min(1, Math.max(0, (e.size - 36) / 160))) };
    });
    spread(knots, model.entries, cases, this.cx, this.cy, this.R);
    model.entries.forEach((e, ei) => {
      const k = knots[ei];
      k.kr = rng(hash(e.id));
      k.dot = Math.max(3.6, Math.min(5.5, k.R * 0.45));
      k.disk = dotOf(k.dot);
      k.nodes = k.disk.length;
      k.lines = 0;
    });
    const links = webLinks(model.entries, knots);
    const linkLen = links.reduce((t, c) => t + c.len * (c.same ? LINE.per : LINE.crossPer), 0);
    const linkK = Math.min(1, 14000 / (linkLen || 1));   // a guard: some thousands of points at most
    const linkN = links.map((c) => Math.max(4, Math.round(c.len * (c.same ? LINE.per : LINE.crossPer) * linkK)));
    const linkTotal = linkN.reduce((t, n) => t + n, 0);
    const total = knots.reduce((t, k) => t + k.nodes + k.lines + 1, 0) + linkTotal + 8;
    const g = group(total, ['kind', 'ent', 'la', 'lb', 'lu', 'li']);
    let i = 0;
    const put = (x, y, a, sz, k, kind, ent) => {
      g.hx[i] = x; g.hy[i] = y; g.a[i] = a; g.sz[i] = sz; g.k[i] = k; g.d[i] = dampFor(k); g.kind[i] = kind; g.ent[i] = ent; g.ph[i] = r() * 6.283;
      // The first time, everything gathers out of a soft puff at the middle.
      if (snap) { g.x[i] = x; g.y[i] = y; }   // placed below, once every home is known
      else {
        const gather = first && kind !== 0;   // the background grain is simply there
        g.x[i] = gather ? this.cx + (x - this.cx) * 0.12 + gauss(r) * 18 : x; g.y[i] = gather ? this.cy + (y - this.cy) * 0.12 + gauss(r) * 18 : y;
      }
      i++;
    };

    this.pos = new Map(); this.knotR = new Map(); this.entIndex = new Map(); this.lateIds = [];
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
      const { kr, R, disk, kx, ky, nodes, lines } = knots[ei];
      this.pos.set(e.id, [kx, ky]);
      this.entIndex.set(e.id, ei);
      if (e.dayDiff != null && e.dayDiff < 0) this.lateIds.push(e.id);
      this.knotR.set(e.id, R);
      starts.set(e.id, [i, nodes + lines]);
      const dim = e.due == null ? 0.6 : 1;
      // Its dot.
      for (const [dx, dy, al] of disk) {
        put(kx + dx, ky + dy, al * (0.9 + 0.1 * kr()) * dim, 1.15, 0.025 + kr() * 0.02, 3, ei);
      }
      put(kx, ky, 0, 1, 0.05, 4, ei);   // its centre, kept as a point (unseen) for the morph's count
    });
    // The links: the same lines, belonging to both ends.
    const linkStart = i;
    // Each line's first, middle and last points (see frame(): once its points
    // have settled, the line is stroked between its ends, and they step aside).
    const L3 = new Int32Array(links.length * 3), Lx = new Float32Array(links.length);
    links.forEach((c, li) => {
      L3[li * 3] = i; L3[li * 3 + 1] = i + (linkN[li] >> 1); L3[li * 3 + 2] = i + linkN[li] - 1;
      Lx[li] = 0.5 / Math.max(1, linkN[li] - 1);
      const lr = rng((c.a * 7919 + c.b * 104729) ^ 0x2545f491);
      const dim = model.entries[c.a].due == null && model.entries[c.b].due == null ? 0.6 : 1;
      // Evenly along it, on it exactly, all on one spring: a solid line.
      for (let j = 0; j < linkN[li]; j++) {
        const u = (j + 0.5) / linkN[li];
        const [px, py] = onCurve(c, u);
        put(px, py, (c.same ? LINE.a : LINE.crossA) * (0.92 + 0.08 * lr()) * dim, 1.1, 0.035, 5, -1);
        g.la[i - 1] = c.a + 1; g.lb[i - 1] = c.b + 1; g.lu[i - 1] = u; g.li[i - 1] = li;
      }
    });
    const linkSpan = [linkStart, i - linkStart];
    this.links = { n: links.length, at: L3, ext: Lx, dev: new Float32Array(links.length), settle: new Float32Array(links.length), a: new Float32Array(links.length), ends: new Float32Array(links.length * 4) };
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
         part of the cloud and join it. Nothing simply vanishes. */
      const spare = [];
      for (const [id, [s0, n0]] of oldStart) {
        // An entry that stays keeps its first points and its centre; one
        // that shrank has some over. One that went has all of them over.
        const kept = starts.get(id);
        const [q0, q1] = kept ? [s0 + Math.min(n0, kept[1]), s0 + n0 - 1] : [s0, s0 + n0];
        for (let q = q0; q <= q1 && q < old.n; q++) if (old.m[q] >= 0.03) spare.push(q);
      }
      const ol = this.linkSpan;
      if (ol) for (let q = ol[0] + Math.min(ol[1], linkSpan[1]); q < ol[0] + ol[1] && q < old.n; q++) if (old.m[q] >= 0.03) spare.push(q);
      const spr = rng(Date.now() ^ 0x5f3759df);
      for (let q = spare.length - 1; q > 0; q--) { const j = (spr() * (q + 1)) | 0; const t = spare[q]; spare[q] = spare[j]; spare[j] = t; }
      let si = 0;
      for (const [id, [s, n]] of starts) {
        const o = oldStart.get(id);
        if (!o) continue;
        for (let j = 0; j < Math.min(n, o[1]); j++) { g.x[s + j] = old.x[o[0] + j]; g.y[s + j] = old.y[o[0] + j]; g.vx[s + j] = old.vx[o[0] + j]; g.vy[s + j] = old.vy[o[0] + j]; }
        g.x[s + n] = old.x[o[0] + o[1]]; g.y[s + n] = old.y[o[0] + o[1]];
      }
      for (let j = 0; j < Math.min(old.n, g.n) && g.kind[j] < 3 && old.kind[j] === g.kind[j]; j++) { g.x[j] = old.x[j]; g.y[j] = old.y[j]; }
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
          // More letters than the knot has points: the rest fold into it and fade.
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
      // The case lines: the old ones' points move to the new ones; any more
      // are made of what went, or condense where they land.
      for (let j = 0; j < linkSpan[1]; j++) {
        const t = linkSpan[0] + j;
        if (ol && j < ol[1]) { const q = ol[0] + j; g.x[t] = old.x[q]; g.y[t] = old.y[q]; g.vx[t] = old.vx[q] * 0.5; g.vy[t] = old.vy[q] * 0.5; }
        else if (si < spare.length) { const q = spare[si++]; g.x[t] = old.x[q]; g.y[t] = old.y[q]; }
        else { g.x[t] = g.hx[t] + gauss(cr) * 20; g.y[t] = g.hy[t] + gauss(cr) * 20; }
      }
      if (si < spare.length) {
        const near = homesNear(g.n, (j) => [g.hx[j], g.hy[j]], (j) => g.kind[j] !== 0, spr);
        for (; si < spare.length; si++) { const q = spare[si], t = near(old.x[q], old.y[q]); if (t >= 0) this.merge(old.x[q], old.y[q], t, spr); }
      }
    }
    this.entStart = starts;
    this.linkSpan = linkSpan;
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
      const at = this.pos.get(en.id); if (!at) return;
      const P = G.per[this.entCase[ei]];
      spots.set(en.id, this.layerProj(G, at[0] - this.cx, at[1] - this.cy, P.cs, P.sn, P.dy));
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

    // The cloud.
    const g = this.cloud;
    const LK = this.links || { n: 0 };
    if (LK.n) LK.dev.fill(0);
    for (let i = 0; i < g.n; i++) {
      const kind = g.kind[i];
      const drift = kind === 1 ? 2.2 : kind === 0 ? 2.6 : 0.9;
      // An entry's points sway together, so its dot keeps its shape.
      const ph = kind === 3 ? g.ent[i] * 1.7 : g.ph[i];
      let tx, ty;
      if (kind === 5) {
        // A line sways between its two ends' sways, so it stays straight and on them.
        const pa = (g.la[i] - 1) * 1.7, pb = (g.lb[i] - 1) * 1.7, u = g.lu[i];
        tx = g.hx[i] + ((1 - u) * Math.sin(T * 0.5 + pa) + u * Math.sin(T * 0.5 + pb)) * drift * amp;
        ty = g.hy[i] + ((1 - u) * Math.cos(T * 0.42 + pa * 1.3) + u * Math.cos(T * 0.42 + pb * 1.3)) * drift * amp;
      } else { tx = g.hx[i] + Math.sin(T * 0.5 + ph) * drift * amp; ty = g.hy[i] + Math.cos(T * 0.42 + ph * 1.3) * drift * amp; }
      if (drag && g.ent[i] === dragEi) { tx += drag.dx; ty += drag.dy; }
      const hot = hv && g.ent[i] === hiEi;
      if (hot) ty -= 4 * hv;
      // On its case's pane. A link between two cases has no pane: it fades.
      let pk = -1, cross = false;
      if (lay) {
        if (kind === 5) { const ca = this.entCase[g.la[i] - 1], cb = this.entCase[g.lb[i] - 1]; pk = ca ?? -1; cross = ca !== cb; }
        else if (g.ent[i] >= 0) pk = this.entCase[g.ent[i]] ?? -1;
        if (pk >= 0) { const P = lay.per[pk]; [tx, ty] = this.layerProj(lay, tx - this.cx, ty - this.cy, P.cs, P.sn, P.dy); }
      }
      // A case line: it stays lit while either end is hovered, and steps out
      // of the way while either end is dragged.
      const lk = kind === 5, ends = lk ? [g.la[i] - 1, g.lb[i] - 1] : null;
      g.vx[i] = g.vx[i] * g.d[i] + (tx - g.x[i]) * g.k[i]; g.vy[i] = g.vy[i] * g.d[i] + (ty - g.y[i]) * g.k[i];
      g.x[i] += g.vx[i]; g.y[i] += g.vy[i];
      if (lk) {
        const li = g.li[i], d = Math.abs(g.x[i] - tx) + Math.abs(g.y[i] - ty);
        if (d > LK.dev[li]) LK.dev[li] = d;
        if (i === LK.at[li * 3]) { LK.ends[li * 4] = tx; LK.ends[li * 4 + 1] = ty; }
        else if (i === LK.at[li * 3 + 2]) { LK.ends[li * 4 + 2] = tx; LK.ends[li * 4 + 3] = ty; }
      }
      let a = g.a[i] * this.cloudDim;
      if (lk && drag && (ends[0] === dragEi || ends[1] === dragEi)) a *= 0.1;
      if (hv) a = hot ? Math.min(1, a + (Math.min(1, a * 1.6 + 0.12) - a) * hv) : lk && (ends[0] === hiEi || ends[1] === hiEi) ? a : a * (1 - HOVER_DIM * hv);
      if (L.on > 0.01) { const d = Math.hypot(g.x[i] - L.x, g.y[i] - L.y); if (d < L.r) a = a + (g.a[i] - a) * L.on; }
      // While an entry is open the field thins to a faint ground; its own knot goes entirely.
      if (opening) a *= g.ent[i] === openEi ? 1 - e : fadeCloud;
      if (lay) { if (cross) a *= 1 - lp; if (pk >= 0) a *= 1 - (1 - this.paneA[pk]) * lp; }
      g.m[i] = a;
      if (lk && i === LK.at[g.li[i] * 3 + 1]) LK.a[g.li[i]] = a;
    }

    // A line whose points all sit on it is drawn as one stroke instead: evenly
    // spaced points a pixel apart beat against the pixel grid in streaks.
    for (let li = 0; li < LK.n; li++) {
      const to = LK.dev[li] < 0.75 ? 1 : 0;
      LK.settle[li] += (to - LK.settle[li]) * 0.2;
    }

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

    // Points: one path per opacity band. The cloud goes through the camera.
    ctx.fillStyle = INK;
    for (const grp of [g, f, dg, p]) for (let i = 0; i < grp.n; i++) grp.band[i] = grp.m[i] < 0.03 ? 255 : Math.min(BANDS - 1, Math.floor(grp.m[i] * BANDS));
    for (let i = 0; i < g.n; i++) {
      if (g.kind[i] !== 5) continue;
      const m = g.m[i] * (1 - LK.settle[g.li[i]]);
      g.band[i] = m < 0.03 ? 255 : Math.min(BANDS - 1, Math.floor(m * BANDS));
    }
    if (LK.n) {
      ctx.strokeStyle = INK; ctx.lineWidth = 1.1;
      for (let b = 0; b < BANDS; b++) {
        ctx.globalAlpha = (b + 0.6) / BANDS;
        ctx.beginPath();
        let any = false;
        for (let li = 0; li < LK.n; li++) {
          const m = LK.a[li] * LK.settle[li];
          if (m < 0.03 || Math.min(BANDS - 1, Math.floor(m * BANDS)) !== b) continue;
          const E = LK.ends, q = li * 4, x0 = E[q], y0 = E[q + 1], x1 = E[q + 2], y1 = E[q + 3], k = LK.ext[li];
          ctx.moveTo(x0 + (x0 - x1) * k, y0 + (y0 - y1) * k); ctx.lineTo(x1 + (x1 - x0) * k, y1 + (y1 - y0) * k);
          any = true;
        }
        if (any) ctx.stroke();
      }
      ctx.lineWidth = 1;
    }
    for (let b = 0; b < BANDS; b++) {
      ctx.globalAlpha = (b + 0.6) / BANDS;
      ctx.beginPath();
      for (let i = 0; i < g.n; i++) {
        if (g.band[i] !== b) continue;
        const s = g.sz[i], x = g.x[i], y = g.y[i];
        ctx.rect(x - s / 2, y - s / 2, s, s);
      }
      for (const grp of [f, dg, p]) for (let i = 0; i < grp.n; i++) { if (grp.band[i] !== b) continue; const s = grp.sz[i]; ctx.rect(grp.x[i] - s / 2, grp.y[i] - s / 2, s, s); }
      ctx.fill();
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
    // Time rings and the now cross, in the field only.
    const ringA = (1 - e) * (this.rings ? 1 : 0) * (1 - HOVER_DIM * this.hover) * flat;
    if (ringA > 0.02) {
      ctx.setLineDash([1.4, 4]);
      ctx.strokeStyle = `rgba(236,236,232,${0.32 * ringA})`;
      for (const rn of this.ringRn) { ctx.beginPath(); ctx.arc(this.cx, this.cy, rn * this.R, 0, 6.283); ctx.stroke(); }
      ctx.setLineDash([]);
    }
    if (e < 0.98) {
      ctx.strokeStyle = `rgba(236,236,232,${0.5 * (1 - e) * flat})`;
      ctx.beginPath(); ctx.moveTo(this.cx - 6, this.cy); ctx.lineTo(this.cx + 6, this.cy); ctx.moveTo(this.cx, this.cy - 6); ctx.lineTo(this.cx, this.cy + 6); ctx.stroke();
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

  /* Trackers, links, the lens, the ghost of a new entry, the opened entry's steps. */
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
        const { x, y, from } = this.ghost;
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
