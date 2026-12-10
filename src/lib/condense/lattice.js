/**
 * lattice.js — the calendar, drawn in points.
 *
 * The same stuff as the cloud (engine.js): points on a canvas, each springing
 * toward a home, drawn one path per opacity band. Here the homes are lines:
 * every line of the month (or of the class week) is a fine run of points, with
 * a small knot where two lines cross, a faint haze on today and, in the class
 * week, a pale patch of points for each class.
 *
 * Arriving from the dashboard, the cloud's own points (lib/condense/handoff.js)
 * spring from where they were into these lines while the square frame
 * stretches into this one; points left over fly to points of these lines and
 * join them (see below). Changing the
 * layout (another month, the class week) moves the same points to the new
 * lines, so one grid re-forms into the next.
 *
 * Two things for a board that pans and zooms (views/Plan.jsx):
 *   - `view` { x, y, k }: every point but the grain lives on the board, and
 *     is drawn at x * k + view.x; outside the frame it fades out. Moving the
 *     view moves nothing in the physics, so the lines stay on their cards.
 *   - `key` on a line, node (third element) or patch: on the next layout its
 *     points go to the item with the same key, wherever it moved, so a card
 *     that grows as it is written in does not send every point after it
 *     across the board. A keyed item that is gone gives its points to the
 *     items that are new (another case opened: the last one's points become
 *     this one's).
 *
 * No point simply vanishes in a morph. Every point handed over, or left over
 * by a layout, is used once before any is used twice; and what a picture has
 * no place for flies to a point of it, takes on that point's brightness and
 * size, and fades only once it has landed there, so it joins the picture.
 */

import { ARRIVE_MS, dampFor, easeOut, gauss, group, homesNear, rng, ruledRect, shuffled } from './engine.js';
import { collect, take } from './handoff.js';

const INK = 'rgb(236,236,232)';
const BG = '#050506';
const BANDS = 6;
const FREE_CAP = 16000;    // as many as a screen can hand over (handoff.js CAP)
const lerp = (a, b, t) => a + (b - a) * t;

export class Lattice {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.w = 0; this.h = 0; this.dpr = 1;
    this.p = group(1, ['kind', 'sx', 'sy']);
    this.free = group(FREE_CAP, ['life']);
    this.view = null;
    this.ranges = new Map();
    this.freeAt = 0;
    this.rect = null;            // the frame, where it is going
    this.from = null;            // the frame, where it was (it changes shape over ARRIVE_MS)
    this.fromAt = 0;
    this.hi = null; this.hiOn = 0;
    this.shiftX = 0; this.shift = 0;
    this.fadeIn = 1;
    this.snap = take();
    this.seed = 1;
    this.calm = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    this.raf = 0;
    this.t0 = performance.now();
    this.loop = this.loop.bind(this);
  }

  start() { if (!this.raf) this.raf = requestAnimationFrame(this.loop); }
  stop() { cancelAnimationFrame(this.raf); this.raf = 0; }
  loop(now) { this.raf = requestAnimationFrame(this.loop); this.frame(now); }

  resize(w, h) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.w = w; this.h = h; this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = `${w}px`; this.canvas.style.height = `${h}px`;
  }

  /** The frame as it is drawn now. */
  frameNow(now = performance.now()) {
    const R = this.rect;
    if (!R) return null;
    if (!this.from) return R;
    const t = easeOut(Math.min(1, (now - this.fromAt) / ARRIVE_MS)), A = this.from;
    if (t >= 1) { this.from = null; return R; }
    return { x0: lerp(A.x0, R.x0, t), y0: lerp(A.y0, R.y0, t), x1: lerp(A.x1, R.x1, t), y1: lerp(A.y1, R.y1, t) };
  }

  snapshot() {
    const g = this.p;
    return collect([{ n: g.n, x: g.sx, y: g.sy, m: g.m, sz: g.sz }, this.free], this.frameNow() || { x0: 0, y0: 0, x1: this.w, y1: this.h });
  }

  /* The board goes: its points stay where they are on the screen. */
  dropView() {
    const g = this.p;
    if (!this.view) return;
    for (let i = 0; i < g.n; i++) if (g.kind[i] !== 0) { g.x[i] = g.sx[i]; g.y[i] = g.sy[i]; g.hx[i] = g.sx[i]; g.hy[i] = g.sy[i]; }
    g.onB = false;
    this.view = null;
  }

  /* Board points (anything but grain, with a view) to the screen and back. */
  onBoard(kind) { return !!this.view && kind !== 0; }
  toScreen(x, y) { const V = this.view; return [x * V.k + V.x, y * V.k + V.y]; }
  toBoard(x, y) { const V = this.view; return [(x - V.x) / V.k, (y - V.y) / V.k]; }

  /**
   * Where the points go.
   *   frame  { x0, y0, x1, y1 }
   *   lines  [{ x0, y0, x1, y1, a, gap }]   a = how strong, gap = px between points
   *   nodes  [[x, y]]                        where lines cross
   *   patches [{ x0, y0, x1, y1, a, per?, cap? }]  filled with a scatter, one point per `per` px²
   *   glow   { x0, y0, x1, y1 } | null       a faint haze (today)
   *   dust   { x0, y0, x1, y1 } | null       board only: a fine scatter the board's area over
   */
  setLayout({ frame, lines = [], nodes = [], patches = [], glow = null, dust = null }) {
    const r = rng(this.seed++ * 7919);
    const old = this.p;
    const first = !this.rect;
    const snap = first ? this.snap : null;
    this.snap = null;
    const area = (this.w * this.h) / (1280 * 800);

    const grain = Math.round(900 * area);
    // Dust comes in fixed tiles of the board, so the same tile is the same points every time.
    const TILE = 320, PER_TILE = 30, tiles = [];
    if (dust) {
      for (let ty = Math.floor(dust.y0 / TILE); ty <= Math.floor(dust.y1 / TILE) && tiles.length < 360; ty++) for (let tx = Math.floor(dust.x0 / TILE); tx <= Math.floor(dust.x1 / TILE) && tiles.length < 360; tx++) tiles.push([tx, ty]);
    }
    let total = grain + nodes.length * 14 + (glow ? 160 : 0) + tiles.length * PER_TILE;
    for (const l of lines) total += Math.ceil(Math.hypot(l.x1 - l.x0, l.y1 - l.y0) / (l.gap || 2.1)) + 1;
    const count = (q) => Math.min(q.cap || 700, Math.ceil(((q.x1 - q.x0) * (q.y1 - q.y0)) / (q.per || 55)));
    for (const q of patches) total += count(q);
    const g = group(total, ['kind', 'sx', 'sy']);
    let i = 0;
    const ranges = new Map();
    const mark = (key, s) => { if (key != null) ranges.set(String(key), [s, i - s]); };
    const put = (x, y, a, sz, k, kind) => {
      g.hx[i] = x; g.hy[i] = y; g.a[i] = a; g.sz[i] = sz; g.k[i] = k; g.d[i] = dampFor(k); g.kind[i] = kind; g.ph[i] = r() * 6.283;
      i++;
    };
    // Grain first, so a re-layout keeps it where it is.
    for (let j = 0; j < grain; j++) put(r() * this.w, r() * this.h, 0.04 + r() * 0.09, 0.8 + r() * 0.6, 0.02, 0);
    for (const l of lines) {
      const s0 = i;
      const len = Math.hypot(l.x1 - l.x0, l.y1 - l.y0);
      const n = Math.ceil(len / (l.gap || 2.1));
      const nx = -(l.y1 - l.y0) / (len || 1), ny = (l.x1 - l.x0) / (len || 1);
      const ph = r() * 6.283, fq = 0.012 + r() * 0.02;
      for (let j = 0; j <= n; j++) {
        const t = Math.min(1, (j + r() * 0.8) / n), off = gauss(r) * 0.5;
        // Brighter and dimmer stretches along a line, so it reads as grain, not a stroke.
        const wave = 0.7 + 0.3 * Math.sin(t * len * fq + ph);
        put(lerp(l.x0, l.x1, t) + nx * off, lerp(l.y0, l.y1, t) + ny * off, (l.a || 0.5) * (0.3 + 0.7 * r()) * wave, 0.7 + r() * 0.9, 0.022 + r() * 0.03, 1);
      }
      mark(l.key, s0);
    }
    for (const [x, y, key] of nodes) {
      const s0 = i;
      for (let j = 0; j < 14; j++) put(x + gauss(r) * 1.5, y + gauss(r) * 1.5, 0.45 + r() * 0.45, 0.8 + r() * 0.9, 0.03 + r() * 0.03, 2);
      mark(key, s0);
    }
    for (const q of patches) {
      const n = count(q), s0 = i;
      for (let j = 0; j < n; j++) put(lerp(q.x0, q.x1, r()), lerp(q.y0, q.y1, r()), (q.a || 0.25) * (0.35 + 0.65 * r()), 0.7 + r() * 0.8, 0.02 + r() * 0.03, 3);
      mark(q.key, s0);
    }
    for (const [tx, ty] of tiles) {
      const s0 = i, tr = rng(((tx * 73856093) ^ (ty * 19349663)) >>> 0);
      for (let j = 0; j < PER_TILE; j++) put((tx + tr()) * TILE, (ty + tr()) * TILE, 0.06 + tr() * 0.1, 0.7 + tr() * 0.7, 0.02, 4);
      mark(`d${tx},${ty}`, s0);
    }
    if (glow) {
      const cx = (glow.x0 + glow.x1) / 2, cy = (glow.y0 + glow.y1) / 2, sx = (glow.x1 - glow.x0) * 0.26, sy = (glow.y1 - glow.y0) * 0.26;
      for (let j = 0; j < 160; j++) put(cx + gauss(r) * sx, cy + gauss(r) * sy, 0.1 + r() * 0.28, 0.8 + r() * 0.9, 0.03, 2);
    }
    g.n = i;

    // Where each point starts.
    const now = performance.now();
    if (snap) {
      // From the screen before: every point starts at one of its points, each
      // of them used once before any is used twice, in a random order so the
      // picture comes apart and re-forms rather than sliding.
      const sr = rng(4517), order = shuffled(snap.n, sr);
      for (let j = 0; j < g.n; j++) {
        const s = order[j % snap.n];
        if (this.onBoard(g.kind[j])) [g.x[j], g.y[j]] = this.toBoard(snap.x[s], snap.y[s]);
        else { g.x[j] = snap.x[s]; g.y[j] = snap.y[s]; }
      }
      // More came over than this picture has places for: the rest fly to
      // points of it, spread over the whole of it as the others are, and join.
      if (snap.n > g.n) {
        const homes = this.homesOf(g, frame);
        if (homes.length) for (let q = g.n; q < snap.n; q++) { const s = order[q]; this.merge(g, homes[(sr() * homes.length) | 0], snap.x[s], snap.y[s], sr); }
      }
      this.from = snap.frame; this.fromAt = now;
    } else if (first) {
      // From nothing: the lines condense out of a loose scatter around them.
      for (let j = 0; j < g.n; j++) {
        const spread = g.kind[j] === 0 ? 0 : 46;
        g.x[j] = g.hx[j] + gauss(r) * spread; g.y[j] = g.hy[j] + gauss(r) * spread;
      }
      this.fadeIn = 0;
    } else {
      // Another layout: the same points move to the new lines.
      const src = new Int32Array(g.n);
      for (let j = 0; j < g.n; j++) src[j] = j < old.n ? j : (r() * old.n) | 0;
      // Keyed items take their own points back; new ones condense where they land.
      const keyed = ranges.size > 0, born = new Uint8Array(g.n);
      for (const [key, [s0, n]] of ranges) {
        const o = this.ranges.get(key);
        if (o && o[1] > 0) for (let q = 0; q < n; q++) src[s0 + q] = o[0] + Math.min(o[1] - 1, Math.floor((q * o[1]) / n));
        else if (keyed) for (let q = 0; q < n; q++) born[s0 + q] = 1;
      }
      // The old points nothing above takes (an item gone, a line shorter,
      // fewer lines): the makings of what is new, in a random order.
      const used = new Uint8Array(old.n);
      for (let j = 0; j < g.n; j++) if (!born[j]) used[src[j]] = 1;
      const spare = [];
      for (let s = 0; s < old.n; s++) if (!used[s] && old.m[s] >= 0.03) spare.push(s);
      for (let q = spare.length - 1; q > 0; q--) { const t = (r() * (q + 1)) | 0; const v = spare[q]; spare[q] = spare[t]; spare[t] = v; }
      let si = 0;
      for (let j = 0; j < g.n; j++) {
        const nb = this.onBoard(g.kind[j]);
        let s;
        if (born[j]) {
          // New: made of a point that went, or, with none left, condensing where it lands.
          if (si >= spare.length) { g.x[j] = g.hx[j] + gauss(r) * 26; g.y[j] = g.hy[j] + gauss(r) * 26; g.vx[j] = 0; g.vy[j] = 0; continue; }
          s = spare[si++];
        } else s = src[j];
        // Board to board stays put; anything else goes by where it was last drawn.
        let x, y;
        if (nb && old.onB && old.kind[s] !== 0) { x = old.x[s]; y = old.y[s]; }
        else if (nb) [x, y] = this.toBoard(old.sx[s], old.sy[s]);
        else { x = old.sx[s]; y = old.sy[s]; }
        g.x[j] = x; g.y[j] = y;
        if (born[j] && nb !== (old.onB && old.kind[s] !== 0)) { g.vx[j] = 0; g.vy[j] = 0; }
        else { g.vx[j] = old.vx[s] * 0.5; g.vy[j] = old.vy[s] * 0.5; }
      }
      // Still more than is needed: each flies into the nearest part of the
      // picture and joins it.
      if (si < spare.length) {
        const homes = this.homesOf(g, frame);
        const near = homesNear(homes.length, (q) => this.homeOnScreen(g, homes[q]), () => true, r);
        for (; si < spare.length; si++) { const s = spare[si], q = near(old.sx[s], old.sy[s]); if (q >= 0) this.merge(g, homes[q], old.sx[s], old.sy[s], r); }
      }
      const cur = this.frameNow(now);
      if (cur && (Math.abs(cur.x0 - frame.x0) + Math.abs(cur.y0 - frame.y0) + Math.abs(cur.x1 - frame.x1) + Math.abs(cur.y1 - frame.y1) > 1)) { this.from = cur; this.fromAt = now; }
    }
    for (let j = 0; j < g.n; j++) {
      if (this.onBoard(g.kind[j])) [g.sx[j], g.sy[j]] = this.toScreen(g.x[j], g.y[j]);
      else { g.sx[j] = g.x[j]; g.sy[j] = g.y[j]; }
    }
    g.onB = !!this.view;
    this.p = g;
    this.ranges = ranges;
    this.rect = frame;
  }

  spawn(x, y, vx, vy, hx, hy, k, a, sz, life, d = 0.93) {
    const f = this.free, i = this.freeAt;
    this.freeAt = (i + 1) % FREE_CAP;
    if (f.n < FREE_CAP) f.n++;
    f.x[i] = x; f.y[i] = y; f.vx[i] = vx; f.vy[i] = vy; f.hx[i] = hx; f.hy[i] = hy; f.k[i] = k; f.d[i] = d; f.a[i] = a; f.sz[i] = sz; f.life[i] = life;
  }

  /** Home j of group g, where it is drawn on the screen. */
  homeOnScreen(g, j) { return this.onBoard(g.kind[j]) ? this.toScreen(g.hx[j], g.hy[j]) : [g.hx[j], g.hy[j]]; }

  /* The homes a stray point may join: all of them, but on a board only those
     inside the frame, where they can be seen. */
  homesOf(g, frame) {
    const out = [];
    for (let j = 0; j < g.n; j++) {
      if (this.view && g.kind[j] !== 0) {
        const [x, y] = this.homeOnScreen(g, j);
        if (x < frame.x0 || x > frame.x1 || y < frame.y0 || y > frame.y1) continue;
      }
      out.push(j);
    }
    return out;
  }

  /* A point with no place of its own: it flies from (x, y) to home t, takes on
     that point's brightness and size, and fades only once it is there. */
  merge(g, t, x, y, r) {
    const [hx, hy] = this.homeOnScreen(g, t), k = 0.03 + r() * 0.02;
    // Landed (within a few px) by ~0.56s; the fade starts at 0.65s at the earliest.
    this.spawn(x, y, 0, 0, hx, hy, k, g.a[t], g.sz[t], 1.25 + r() * 0.5, dampFor(k));
  }

  /** The page turns: every line is pushed the way it went and springs back. */
  kick(dir) {
    const g = this.p, r = rng(Date.now());
    for (let i = 0; i < g.n; i++) if (g.kind[i] !== 0) { g.vx[i] += dir * -(5 + r() * 9); g.vy[i] += (r() - 0.5) * 2; }
  }

  /** Light the lines around a rect (a day an entry is being carried over). */
  highlight(rect) { this.hi = rect; }

  frame(now) {
    const ctx = this.ctx, T = (now - this.t0) / 1000, amp = this.calm ? 0 : 1;
    this.hiOn += ((this.hi ? 1 : 0) - this.hiOn) * 0.2;
    this.shift += (this.shiftX - this.shift) * 0.3;
    this.fadeIn = Math.min(1, this.fadeIn + 1 / 36);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = BG; ctx.fillRect(0, 0, this.w, this.h);
    const fr = this.frameNow(now);
    if (fr) ruledRect(ctx, fr.x0, fr.y0, fr.x1, fr.y1);

    const g = this.p, H = this.hi, hiOn = this.hiOn, sh = this.shift, V = this.view;
    for (let i = 0; i < g.n; i++) {
      const kind = g.kind[i];
      const drift = kind === 0 ? 2.6 : kind === 3 ? 1.4 : kind === 4 ? 1.2 : 0.55;
      const tx = g.hx[i] + (kind ? sh : 0) + Math.sin(T * 0.5 + g.ph[i]) * drift * amp;
      const ty = g.hy[i] + Math.cos(T * 0.42 + g.ph[i] * 1.3) * drift * amp;
      g.vx[i] = g.vx[i] * g.d[i] + (tx - g.x[i]) * g.k[i]; g.vy[i] = g.vy[i] * g.d[i] + (ty - g.y[i]) * g.k[i];
      g.x[i] += g.vx[i]; g.y[i] += g.vy[i];
      let a = g.a[i] * (kind ? this.fadeIn : 1);
      if (hiOn > 0.01 && (kind === 1 || kind === 2) && H && g.hx[i] > H.x0 - 4 && g.hx[i] < H.x1 + 4 && g.hy[i] > H.y0 - 4 && g.hy[i] < H.y1 + 4) a = Math.min(1, a * (1 + 1.8 * hiOn) + 0.15 * hiOn);
      if (V && kind) {
        // On the board: drawn through the view, and only inside the frame.
        const x = g.x[i] * V.k + V.x, y = g.y[i] * V.k + V.y;
        g.sx[i] = x; g.sy[i] = y;
        if (fr) { const d = Math.min(x - fr.x0, fr.x1 - x, y - fr.y0, fr.y1 - y); a *= d <= 0 ? 0 : d >= 18 ? 1 : d / 18; }
      } else { g.sx[i] = g.x[i]; g.sy[i] = g.y[i]; }
      g.m[i] = a;
    }
    const f = this.free, dt = 1 / 60;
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

    ctx.fillStyle = INK;
    for (const grp of [g, f]) for (let i = 0; i < grp.n; i++) grp.band[i] = grp.m[i] < 0.03 ? 255 : Math.min(BANDS - 1, Math.floor(grp.m[i] * BANDS));
    for (let b = 0; b < BANDS; b++) {
      ctx.globalAlpha = (b + 0.6) / BANDS;
      ctx.beginPath();
      for (let i = 0; i < g.n; i++) { if (g.band[i] !== b) continue; const s = g.sz[i]; ctx.rect(g.sx[i] - s / 2, g.sy[i] - s / 2, s, s); }
      for (let i = 0; i < f.n; i++) { if (f.band[i] !== b) continue; const s = f.sz[i]; ctx.rect(f.x[i] - s / 2, f.y[i] - s / 2, s, s); }
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
}
