/**
 * engine.js — the cloud, drawn on a canvas.
 *
 * Three groups of points, each a set of typed arrays:
 *   cloud  the archive: grain, a lobe of haze per case, the hot core at now,
 *          and a knot per entry (bigger the more is written in it)
 *   title  the entry in front of you, condensed into its letters
 *   free   what is let go: a finished title's points falling to the floor,
 *          and a new sentence streaming into its place
 * Each point springs toward a home that drifts a little, so the cloud breathes
 * and anything moved arrives on its own curve. Nothing here knows React; the
 * screen calls the methods at the bottom.
 *
 * Drawing is one path per opacity band (six of them), not a fill per point:
 * ~12k points cost a couple of milliseconds a frame.
 */

import { hash } from './model.js';

const INK = [236, 236, 232];
const BG = '#050506';
const LATE = '#FF5A4E';
const SQ = 0.86;            // the cloud is a little wider than tall
const TITLE_POOL = 7200;
const FREE_CAP = 9000;
const BANDS = 6;

function rng(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function gauss(r) { let u = 0, v = 0; while (!u) u = r(); while (!v) v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }

function group(cap, extra = []) {
  const g = { n: 0, cap };
  for (const k of ['x', 'y', 'vx', 'vy', 'hx', 'hy', 'a', 'k', 'ph', 'sz', 'm', ...extra]) g[k] = new Float32Array(cap);
  g.band = new Uint8Array(cap);
  return g;
}

export class Cloud {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.w = 0; this.h = 0; this.dpr = 1;
    this.cloud = group(1, ['kind', 'ent']);
    this.title = group(TITLE_POOL);
    this.free = group(FREE_CAP, ['life', 'floor']);
    this.freeAt = 0;
    this.titleN = 0;
    this.model = null;
    this.pos = new Map();       // entry id → [x, y]
    this.knotR = new Map();     // entry id → spread of its knot
    this.lateIds = [];
    // Smoothed state: dim of the cloud, the hole cut around the title, the lens.
    this.dim = 0.46; this.dimT = 0.46;
    this.hole = 1; this.holeT = 1;
    this.lens = { x: 0, y: 0, r: 130, on: 0, onT: 0 };
    this.trackers = [];
    this.offX = 0; this.offY = 0;
    this.targets = null;        // Float32Array of x,y pairs for the title
    this.bbox = null;
    this.focusId = null;
    this.calm = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    this.floorCount = 0;
    this.raf = 0;
    this.t0 = performance.now();
    this.loop = this.loop.bind(this);
  }

  start() { if (!this.raf) this.raf = requestAnimationFrame(this.loop); }
  stop() { cancelAnimationFrame(this.raf); this.raf = 0; }

  resize(w, h) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.w = w; this.h = h; this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = `${w}px`; this.canvas.style.height = `${h}px`;
    this.cx = w / 2; this.cy = h * 0.5;
    this.R = Math.min(w * 0.5, h * 0.6) * 0.88;
    this.floorY = h - 58;
    if (this.model) this.setModel(this.model, { keep: false });
  }

  polar(deg, rn) {
    const a = (deg * Math.PI) / 180;
    return [this.cx + Math.cos(a) * rn * this.R, this.cy + Math.sin(a) * rn * this.R * SQ];
  }

  /* -------------------------------- the cloud ------------------------------- */

  setModel(model, { keep = true } = {}) {
    const first = !this.model;
    const old = this.cloud;
    const oldStart = this.entStart || new Map();
    this.model = model;
    const r = rng(11);
    const cases = model.cases;
    const sector = 360 / Math.max(1, cases.length);
    const scale = this.R / 400;
    const area = (this.w * this.h) / (1280 * 800);

    // Knots get scaled down together if the archive is large.
    const want = model.entries.reduce((s, e) => s + e.size * 2.2, 0);
    const knotScale = want > 3600 ? 3600 / want : 1;
    const hazeEach = Math.round(Math.min(1400, 4200 / Math.max(1, cases.length)));
    const total = Math.round(700 * area) + hazeEach * cases.length + 600 + Math.ceil(want * knotScale) + model.entries.length + 8;
    const g = group(total, ['kind', 'ent']);
    let i = 0;
    const put = (x, y, a, sz, k, kind, ent) => {
      g.hx[i] = x; g.hy[i] = y; g.a[i] = a; g.sz[i] = sz; g.k[i] = k; g.kind[i] = kind; g.ent[i] = ent; g.ph[i] = r() * 6.283;
      g.x[i] = first ? this.cx + (x - this.cx) * 0.05 : x; g.y[i] = first ? this.cy + (y - this.cy) * 0.05 : y;
      i++;
    };
    for (let j = 0, n = Math.round(700 * area); j < n; j++) put(r() * this.w, r() * this.h, 0.04 + r() * 0.1, 0.8 + r() * 0.6, 0.02, 0, -1);
    for (const c of cases) {
      for (let j = 0; j < hazeEach; j++) {
        const a = c.angle + gauss(r) * sector * 0.2;
        const rn = 0.07 + Math.pow(r(), 0.8) * 0.95;
        const [x, y] = this.polar(a, rn);
        put(x, y, (0.22 + r() * 0.42) * (1.15 - rn * 0.95), 0.9 + r() * 0.9, 0.02 + r() * 0.02, 1, -1);
      }
    }
    for (let j = 0; j < 600; j++) { const [x, y] = this.polar(r() * 360, Math.abs(gauss(r)) * 0.065); put(x, y, 0.35 + r() * 0.55, 0.9 + r() * 1, 0.04, 2, -1); }

    this.pos = new Map(); this.knotR = new Map(); this.lateIds = [];
    const starts = new Map();
    model.entries.forEach((e, ei) => {
      const [kx, ky] = this.polar(e.angle, e.rn);
      this.pos.set(e.id, [kx, ky]);
      if (e.dayDiff != null && e.dayDiff < 0) this.lateIds.push(e.id);
      const kr = rng(hash(e.id));
      const n = Math.max(12, Math.round(e.size * 2.2 * knotScale));
      const sg = (6 + Math.sqrt(e.size) * 0.95) * scale;
      this.knotR.set(e.id, sg);
      starts.set(e.id, [i, n]);
      for (let j = 0; j < n; j++) {
        const dx = gauss(kr) * sg * 1.15, dy = gauss(kr) * sg;
        const d = Math.hypot(dx, dy) / sg;
        put(kx + dx, ky + dy, Math.max(0.08, (1.05 - d * 0.4) * (0.45 + kr() * 0.55)) * (e.due == null ? 0.6 : 1), 0.8 + kr() * 1.1, 0.03 + kr() * 0.04, 3, ei);
      }
      put(kx, ky, 1, 3, 0.06, 4, ei);
    });
    g.n = i;
    // Points of an entry that was already here glide from where they were.
    if (keep && !first) {
      for (const [id, [s, n]] of starts) {
        const o = oldStart.get(id);
        if (!o) continue;
        for (let j = 0; j < Math.min(n, o[1]); j++) { g.x[s + j] = old.x[o[0] + j]; g.y[s + j] = old.y[o[0] + j]; g.vx[s + j] = old.vx[o[0] + j]; g.vy[s + j] = old.vy[o[0] + j]; }
      }
      const fixed = Math.min(old.n, g.n);
      for (let j = 0; j < fixed && g.kind[j] < 3 && old.kind[j] === g.kind[j]; j++) { g.x[j] = old.x[j]; g.y[j] = old.y[j]; }
    }
    this.entStart = starts;
    this.cloud = g;
  }

  knotOf(id) { return this.pos.get(id) || [this.cx, this.cy]; }

  /** Entries within r of a point, nearest first. */
  near(x, y, r) {
    const out = [];
    for (const e of this.model?.entries || []) { const [ex, ey] = this.pos.get(e.id); const d = Math.hypot(ex - x, ey - y); if (d <= r) out.push({ e, d, x: ex, y: ey }); }
    return out.sort((a, b) => a.d - b.d);
  }

  /* -------------------------------- the title ------------------------------- */

  /** Lays the text out in points; → the box it fills. */
  layoutTitle(text) {
    const w = this.w, h = this.h;
    const maxW = Math.min(w * 0.84, 1120);
    let size = Math.max(40, Math.min(112, w / 11));
    const off = document.createElement('canvas');
    const ctx = off.getContext('2d', { willReadFrequently: true });
    let lines;
    const font = (s) => `500 ${s}px "Manrope Variable", Manrope, system-ui, sans-serif`;
    for (;;) {
      ctx.font = font(size);
      if ('letterSpacing' in ctx) ctx.letterSpacing = `${-size * 0.025}px`;
      lines = [];
      let line = '';
      for (const word of text.split(/\s+/)) {
        const tryLine = line ? `${line} ${word}` : word;
        if (ctx.measureText(tryLine).width > maxW && line) { lines.push(line); line = word; } else line = tryLine;
      }
      if (line) lines.push(line);
      const widest = Math.max(...lines.map((l) => ctx.measureText(l).width));
      if ((lines.length <= 3 && widest <= maxW) || size <= 40) break;
      size -= 6;
    }
    const lh = size * 1.04;
    const boxH = lh * lines.length;
    const midY = h * 0.46;
    const top = midY - boxH / 2;
    off.width = Math.ceil(w); off.height = Math.ceil(h);
    ctx.font = font(size);
    if ('letterSpacing' in ctx) ctx.letterSpacing = `${-size * 0.025}px`;
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
    lines.forEach((l, li) => ctx.fillText(l, w / 2, top + li * lh + size * 0.8));
    const img = ctx.getImageData(0, 0, off.width, off.height).data;
    const step = size > 80 ? 1.6 : 1.3;
    const pts = [];
    let x0 = w, x1 = 0, y0 = h, y1 = 0;
    const r = rng(hash(text));
    for (let y = Math.max(0, Math.floor(top - 10)); y < Math.min(off.height, top + boxH + 20); y += step) {
      for (let x = 0; x < off.width; x += step) {
        const px = Math.floor(x + r() * step), py = Math.floor(y + r() * step);
        if (img[(py * off.width + px) * 4 + 3] > 140) { pts.push(px, py); if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py; }
      }
    }
    // Keep a fair share, and give the rest of the pool a sparse halo.
    const count = pts.length / 2;
    const core = Math.min(count, Math.round(TITLE_POOL * 0.88));
    const out = new Float32Array(TITLE_POOL * 2);
    const halo = new Uint8Array(TITLE_POOL);
    for (let k = 0; k < core; k++) { const j = Math.floor((k / core) * count + r() * (count / core)) % count; out[k * 2] = pts[j * 2]; out[k * 2 + 1] = pts[j * 2 + 1]; }
    for (let k = core; k < TITLE_POOL && count; k++) { const j = Math.floor(r() * count); out[k * 2] = pts[j * 2] + gauss(r) * size * 0.06; out[k * 2 + 1] = pts[j * 2 + 1] + gauss(r) * size * 0.06; halo[k] = 1; }
    this.targets = out; this.halo = halo;
    this.titleN = count ? TITLE_POOL : 0;
    this.bbox = count ? { x0, y0, x1, y1 } : { x0: w / 2 - 100, y0: midY - 40, x1: w / 2 + 100, y1: midY + 40 };
    return this.bbox;
  }

  /**
   * Puts an entry (or a plain line, with no entry) in front.
   * how: 'emerge' comes out of its knot, 'swap' folds the old one back first,
   * 'burst' lets the old one fall, 'stay' only re-aims (a rename, a resize).
   */
  show(entry, text, how = 'emerge') {
    const go = () => {
      this.focusId = entry ? entry.id : null;
      const box = this.layoutTitle(text);
      const t = this.title;
      const [kx, ky] = entry ? this.knotOf(entry.id) : [this.cx, this.cy];
      const sg = entry ? this.knotR.get(entry.id) || 10 : 14;
      const r = rng(hash(text) ^ 0x9e37);
      for (let i = 0; i < TITLE_POOL; i++) {
        if (how !== 'stay') { t.x[i] = kx + gauss(r) * sg; t.y[i] = ky + gauss(r) * sg; t.vx[i] = 0; t.vy[i] = 0; }
        t.a[i] = this.halo[i] ? 0.18 + r() * 0.3 : 0.5 + r() * 0.5;
        t.k[i] = 0.035 + r() * 0.075;
        t.sz[i] = 0.9 + r() * 0.9;
        t.ph[i] = r() * 6.283;
      }
      t.n = this.titleN;
      this.collapsed = false;
      return box;
    };
    if (how === 'swap' && this.titleN && !this.collapsed) {
      this.collapse();
      clearTimeout(this.swapT);
      return new Promise((res) => { this.swapT = setTimeout(() => res(go()), 260); });
    }
    if (how === 'burst') this.burst();
    return Promise.resolve(go());
  }

  /** Folds the title back into its knot (looking around, or swapping). */
  collapse() {
    this.collapsed = true;
  }
  expand() { this.collapsed = false; }

  setOffset(dx, dy) { this.offX = dx; this.offY = dy; }

  /* --------------------------------- letting go ------------------------------ */

  spawn(x, y, vx, vy, hx, hy, k, a, sz, life, floor) {
    const f = this.free, i = this.freeAt;
    this.freeAt = (i + 1) % FREE_CAP;
    if (f.n < FREE_CAP) f.n++;
    f.x[i] = x; f.y[i] = y; f.vx[i] = vx; f.vy[i] = vy; f.hx[i] = hx; f.hy[i] = hy; f.k[i] = k; f.a[i] = a; f.sz[i] = sz; f.life[i] = life; f.floor[i] = floor; f.ph[i] = Math.random() * 6.283;
  }

  floorSpot(r) {
    const W = Math.min(this.w * 0.62, 140 + this.floorCount * 64);
    const x = this.cx + (r() - 0.5) * W;
    const y = this.floorY - Math.abs(gauss(r)) * 3.2 * (1 - Math.abs(x - this.cx) / (W / 2 + 1));
    return [x, y];
  }

  /** The day's finished work, already settled (on load). */
  setFloor(count) {
    this.floorCount = count;
    const r = rng(77);
    for (let j = 0; j < count * 220; j++) { const [x, y] = this.floorSpot(r); this.spawn(x, y, 0, 0, x, y, 0.05, 0.25 + r() * 0.6, 0.8 + r() * 0.7, -1, 1); }
  }

  /** The title in front breaks up: some of it settles on the floor, the rest drifts off. */
  burst() {
    const t = this.title; const r = rng(Date.now());
    this.floorCount += 1;
    for (let i = 0; i < t.n; i++) {
      const vx = t.vx[i] + (r() - 0.5) * 5, vy = t.vy[i] - (2 + r() * 6);
      if (i % 20 === 0) { const [fx, fy] = this.floorSpot(r); this.spawn(t.x[i], t.y[i], vx, vy, fx, fy, 0.006 + r() * 0.01, 0.3 + r() * 0.6, t.sz[i], -1, 1); }
      else this.spawn(t.x[i], t.y[i], vx, vy, t.x[i] + (r() - 0.5) * 160, t.y[i] - 60 - r() * 220, 0.01 + r() * 0.02, t.a[i], t.sz[i], 0.7 + r() * 0.9, 0);
    }
    t.n = 0;
  }

  /** A new sentence's points travel from where it was typed to where it belongs. */
  stream(rect, to) {
    const r = rng(Date.now());
    for (let j = 0; j < 1500; j++) {
      const x = rect.x0 + r() * (rect.x1 - rect.x0), y = rect.y0 + r() * (rect.y1 - rect.y0);
      this.spawn(x, y, (r() - 0.5) * 2, -(1 + r() * 5), to[0] + gauss(r) * 8, to[1] + gauss(r) * 8, 0.006 + r() * 0.02, 0.3 + r() * 0.6, 0.8 + r() * 0.8, 1.6 + r() * 1.2, 2);
    }
  }

  /* ---------------------------------- modes --------------------------------- */

  /** Focus: the cloud stays back. Look: it comes up and the lens reads it. */
  setLook(on, x, y) {
    if (on) { this.lens.x = x; this.lens.y = y; this.lens.onT = 1; this.dimT = 0.8; this.holeT = 0; this.collapse(); }
    else { this.lens.onT = 0; this.dimT = 0.46; this.holeT = 1; this.trackers = []; }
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
    this.dim += (this.dimT - this.dim) * 0.08;
    this.hole += (this.holeT - this.hole) * 0.08;
    this.lens.on += (this.lens.onT - this.lens.on) * 0.15;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = BG; ctx.fillRect(0, 0, this.w, this.h);

    const box = this.bbox;
    const hcx = box ? (box.x0 + box.x1) / 2 + this.offX : 0, hcy = box ? (box.y0 + box.y1) / 2 + this.offY : 0;
    const hrx = box ? (box.x1 - box.x0) / 2 + 90 : 1, hry = box ? (box.y1 - box.y0) / 2 + 60 : 1;
    const L = this.lens;

    // The cloud.
    const g = this.cloud;
    for (let i = 0; i < g.n; i++) {
      const drift = g.kind[i] === 1 ? 2.4 : g.kind[i] === 0 ? 3 : 1.1;
      const tx = g.hx[i] + Math.sin(T * 0.6 + g.ph[i]) * drift * amp, ty = g.hy[i] + Math.cos(T * 0.5 + g.ph[i] * 1.3) * drift * amp;
      g.vx[i] = g.vx[i] * 0.84 + (tx - g.x[i]) * g.k[i]; g.vy[i] = g.vy[i] * 0.84 + (ty - g.y[i]) * g.k[i];
      g.x[i] += g.vx[i]; g.y[i] += g.vy[i];
      let a = g.a[i] * (g.kind[i] === 4 ? Math.max(this.dim, 0.5) : this.dim);
      if (L.on > 0.01) { const d = Math.hypot(g.x[i] - L.x, g.y[i] - L.y); if (d < L.r) a = a + (g.a[i] - a) * L.on; }
      if (this.hole > 0.01 && box) {
        const dx = (g.x[i] - hcx) / hrx, dy = (g.y[i] - hcy) / hry, d = dx * dx + dy * dy;
        if (d < 1.7) a *= 1 - this.hole * (d < 1 ? 1 : (1.7 - d) / 0.7);
      }
      g.m[i] = a;
    }

    // The title.
    const t = this.title, tg = this.targets;
    if (t.n && tg) {
      const [kx, ky] = this.focusId != null ? this.knotOf(this.focusId) : [this.cx, this.cy];
      const sg = this.focusId != null ? this.knotR.get(this.focusId) || 10 : 14;
      for (let i = 0; i < t.n; i++) {
        let tx, ty;
        if (this.collapsed) { const rr = sg * 1.3 * Math.sqrt((t.ph[i] * 43.17) % 1); tx = kx + Math.cos(t.ph[i]) * rr * 1.15; ty = ky + Math.sin(t.ph[i]) * rr; }
        else { tx = tg[i * 2] + this.offX + Math.sin(T * 0.9 + t.ph[i]) * 0.6 * amp; ty = tg[i * 2 + 1] + this.offY + Math.cos(T * 0.8 + t.ph[i]) * 0.6 * amp; }
        t.vx[i] = t.vx[i] * 0.8 + (tx - t.x[i]) * t.k[i]; t.vy[i] = t.vy[i] * 0.8 + (ty - t.y[i]) * t.k[i];
        t.x[i] += t.vx[i]; t.y[i] += t.vy[i];
        t.m[i] = this.collapsed ? t.a[i] * 0.35 : t.a[i];
      }
    }

    // What has been let go.
    const f = this.free; const dt = 1 / 60;
    for (let i = 0; i < f.n; i++) {
      if (f.life[i] === 0) { f.m[i] = 0; continue; }
      f.vx[i] = f.vx[i] * 0.94 + (f.hx[i] - f.x[i]) * f.k[i]; f.vy[i] = f.vy[i] * 0.94 + (f.hy[i] - f.y[i]) * f.k[i];
      f.x[i] += f.vx[i]; f.y[i] += f.vy[i];
      let a = f.a[i];
      if (f.life[i] > 0) { f.life[i] = Math.max(0, f.life[i] - dt); a *= Math.min(1, f.life[i] / 0.6); }
      if (f.floor[i] === 2 && this.hole > 0.01 && box) { const dx = (f.x[i] - hcx) / hrx, dy = (f.y[i] - hcy) / hry, d = dx * dx + dy * dy; if (d < 1.7) a *= 1 - this.hole * (d < 1 ? 1 : (1.7 - d) / 0.7); }
      f.m[i] = f.floor[i] === 1 ? a * 0.9 : a;
    }

    // Draw: one path per opacity band.
    ctx.fillStyle = `rgb(${INK[0]},${INK[1]},${INK[2]})`;
    for (const grp of [g, f, t]) for (let i = 0; i < grp.n; i++) grp.band[i] = grp.m[i] < 0.03 ? 255 : Math.min(BANDS - 1, Math.floor(grp.m[i] * BANDS));
    for (let b = 0; b < BANDS; b++) {
      ctx.globalAlpha = (b + 0.6) / BANDS;
      ctx.beginPath();
      for (const grp of [g, f, t]) {
        for (let i = 0; i < grp.n; i++) {
          if (grp.band[i] !== b) continue;
          const s = grp.sz[i];
          ctx.rect(grp.x[i] - s / 2, grp.y[i] - s / 2, s, s);
        }
      }
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // A late entry carries one red dot.
    ctx.fillStyle = LATE;
    for (const id of this.lateIds) { const [x, y] = this.pos.get(id) || []; if (x == null) continue; if (this.hole > 0.3 && box) { const hx = (x - hcx) / hrx, hy = (y - hcy) / hry; if (hx * hx + hy * hy < 1.7) continue; } ctx.globalAlpha = Math.max(0.5, this.dim); ctx.beginPath(); ctx.arc(x - 16, y - 14, 2.4, 0, 6.283); ctx.fill(); }
    ctx.globalAlpha = 1;

    // The lens and its trackers.
    if (L.on > 0.02) {
      ctx.strokeStyle = `rgba(236,236,232,${0.5 * L.on})`; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(L.x, L.y, L.r, 0, 6.283); ctx.stroke();
      ctx.strokeStyle = `rgba(236,236,232,${0.4 * L.on})`;
      ctx.beginPath();
      for (let i = 0; i < 72; i++) { const a = (i / 72) * 6.283, len = i % 6 === 0 ? 9 : 4; ctx.moveTo(L.x + Math.cos(a) * L.r, L.y + Math.sin(a) * L.r); ctx.lineTo(L.x + Math.cos(a) * (L.r + len), L.y + Math.sin(a) * (L.r + len)); }
      ctx.stroke();
      ctx.fillStyle = `rgba(236,236,232,${0.06 * L.on})`; ctx.strokeStyle = `rgba(236,236,232,${0.35 * L.on})`;
      ctx.beginPath(); ctx.arc(L.x, L.y, 22, 0, 6.283); ctx.fill(); ctx.stroke();
      ctx.strokeStyle = `rgba(236,236,232,${0.9 * L.on})`;
      for (const tr of this.trackers) bracket(ctx, tr.x - tr.s / 2, tr.y - tr.s / 2, tr.s, tr.s, 7);
    }
  }
}

function bracket(ctx, x, y, w, h, l) {
  ctx.beginPath();
  ctx.moveTo(x, y + l); ctx.lineTo(x, y); ctx.lineTo(x + l, y);
  ctx.moveTo(x + w - l, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + l);
  ctx.moveTo(x + w, y + h - l); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w - l, y + h);
  ctx.moveTo(x + l, y + h); ctx.lineTo(x, y + h); ctx.lineTo(x, y + h - l);
  ctx.stroke();
}
