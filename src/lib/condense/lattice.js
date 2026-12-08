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
 * stretches into this one; points left over drift off and fade. Changing the
 * layout (another month, the class week) moves the same points to the new
 * lines, so one grid re-forms into the next.
 */

import { ARRIVE_MS, dampFor, easeOut, gauss, group, rng, ruledRect } from './engine.js';
import { collect, take } from './handoff.js';

const INK = 'rgb(236,236,232)';
const BG = '#050506';
const BANDS = 6;
const FREE_CAP = 9000;
const lerp = (a, b, t) => a + (b - a) * t;

export class Lattice {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.w = 0; this.h = 0; this.dpr = 1;
    this.p = group(1, ['kind']);
    this.free = group(FREE_CAP, ['life']);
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

  snapshot() { return collect([this.p, this.free], this.frameNow() || { x0: 0, y0: 0, x1: this.w, y1: this.h }); }

  /**
   * Where the points go.
   *   frame  { x0, y0, x1, y1 }
   *   lines  [{ x0, y0, x1, y1, a, gap }]   a = how strong, gap = px between points
   *   nodes  [[x, y]]                        where lines cross
   *   patches [{ x0, y0, x1, y1, a, per?, cap? }]  filled with a scatter, one point per `per` px²
   *   glow   { x0, y0, x1, y1 } | null       a faint haze (today)
   */
  setLayout({ frame, lines = [], nodes = [], patches = [], glow = null }) {
    const r = rng(this.seed++ * 7919);
    const old = this.p;
    const first = !this.rect;
    const snap = first ? this.snap : null;
    this.snap = null;
    const area = (this.w * this.h) / (1280 * 800);

    const grain = Math.round(900 * area);
    let total = grain + nodes.length * 14 + (glow ? 160 : 0);
    for (const l of lines) total += Math.ceil(Math.hypot(l.x1 - l.x0, l.y1 - l.y0) / (l.gap || 2.1)) + 1;
    const count = (q) => Math.min(q.cap || 700, Math.ceil(((q.x1 - q.x0) * (q.y1 - q.y0)) / (q.per || 55)));
    for (const q of patches) total += count(q);
    const g = group(total, ['kind']);
    let i = 0;
    const put = (x, y, a, sz, k, kind) => {
      g.hx[i] = x; g.hy[i] = y; g.a[i] = a; g.sz[i] = sz; g.k[i] = k; g.d[i] = dampFor(k); g.kind[i] = kind; g.ph[i] = r() * 6.283;
      i++;
    };
    // Grain first, so a re-layout keeps it where it is.
    for (let j = 0; j < grain; j++) put(r() * this.w, r() * this.h, 0.04 + r() * 0.09, 0.8 + r() * 0.6, 0.02, 0);
    for (const l of lines) {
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
    }
    for (const [x, y] of nodes) for (let j = 0; j < 14; j++) put(x + gauss(r) * 1.5, y + gauss(r) * 1.5, 0.45 + r() * 0.45, 0.8 + r() * 0.9, 0.03 + r() * 0.03, 2);
    for (const q of patches) {
      const n = count(q);
      for (let j = 0; j < n; j++) put(lerp(q.x0, q.x1, r()), lerp(q.y0, q.y1, r()), (q.a || 0.25) * (0.35 + 0.65 * r()), 0.7 + r() * 0.8, 0.02 + r() * 0.03, 3);
    }
    if (glow) {
      const cx = (glow.x0 + glow.x1) / 2, cy = (glow.y0 + glow.y1) / 2, sx = (glow.x1 - glow.x0) * 0.26, sy = (glow.y1 - glow.y0) * 0.26;
      for (let j = 0; j < 160; j++) put(cx + gauss(r) * sx, cy + gauss(r) * sy, 0.1 + r() * 0.28, 0.8 + r() * 0.9, 0.03, 2);
    }
    g.n = i;

    // Where each point starts.
    const now = performance.now();
    if (snap) {
      // From the screen before: every point starts at one of its points.
      for (let j = 0; j < g.n; j++) { const s = (r() * snap.n) | 0; g.x[j] = snap.x[s]; g.y[j] = snap.y[s]; }
      // What this layout has no room for drifts off and fades.
      const spare = Math.min(FREE_CAP, Math.max(0, snap.n - g.n));
      const cx = (snap.frame.x0 + snap.frame.x1) / 2, cy = (snap.frame.y0 + snap.frame.y1) / 2;
      for (let j = 0; j < spare; j++) {
        const s = (r() * snap.n) | 0, x = snap.x[s], y = snap.y[s];
        const dx = x - cx, dy = y - cy, d = Math.hypot(dx, dy) || 1, out = 90 + r() * 320;
        this.spawn(x, y, 0, 0, x + (dx / d) * out, y + (dy / d) * out, 0.006 + r() * 0.012, snap.a[s], snap.sz[s], 0.6 + r() * 0.9);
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
      for (let j = 0; j < g.n; j++) {
        const s = j < old.n ? j : (r() * old.n) | 0;
        g.x[j] = old.x[s]; g.y[j] = old.y[s]; g.vx[j] = old.vx[s] * 0.5; g.vy[j] = old.vy[s] * 0.5;
      }
      const cur = this.frameNow(now);
      if (cur && (Math.abs(cur.x0 - frame.x0) + Math.abs(cur.y0 - frame.y0) + Math.abs(cur.x1 - frame.x1) + Math.abs(cur.y1 - frame.y1) > 1)) { this.from = cur; this.fromAt = now; }
    }
    this.p = g;
    this.rect = frame;
  }

  spawn(x, y, vx, vy, hx, hy, k, a, sz, life) {
    const f = this.free, i = this.freeAt;
    this.freeAt = (i + 1) % FREE_CAP;
    if (f.n < FREE_CAP) f.n++;
    f.x[i] = x; f.y[i] = y; f.vx[i] = vx; f.vy[i] = vy; f.hx[i] = hx; f.hy[i] = hy; f.k[i] = k; f.d[i] = 0.93; f.a[i] = a; f.sz[i] = sz; f.life[i] = life;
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

    const g = this.p, H = this.hi, hiOn = this.hiOn, sh = this.shift;
    for (let i = 0; i < g.n; i++) {
      const kind = g.kind[i];
      const drift = kind === 0 ? 2.6 : kind === 3 ? 1.4 : 0.55;
      const tx = g.hx[i] + (kind ? sh : 0) + Math.sin(T * 0.5 + g.ph[i]) * drift * amp;
      const ty = g.hy[i] + Math.cos(T * 0.42 + g.ph[i] * 1.3) * drift * amp;
      g.vx[i] = g.vx[i] * g.d[i] + (tx - g.x[i]) * g.k[i]; g.vy[i] = g.vy[i] * g.d[i] + (ty - g.y[i]) * g.k[i];
      g.x[i] += g.vx[i]; g.y[i] += g.vy[i];
      let a = g.a[i] * (kind ? this.fadeIn : 1);
      if (hiOn > 0.01 && kind && H && g.hx[i] > H.x0 - 4 && g.hx[i] < H.x1 + 4 && g.hy[i] > H.y0 - 4 && g.hy[i] < H.y1 + 4) a = Math.min(1, a * (1 + 1.8 * hiOn) + 0.15 * hiOn);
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
      for (const grp of [g, f]) for (let i = 0; i < grp.n; i++) { if (grp.band[i] !== b) continue; const s = grp.sz[i]; ctx.rect(grp.x[i] - s / 2, grp.y[i] - s / 2, s, s); }
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
}
