/**
 * ink.js — the screen's words, drawn in points.
 *
 * The page still lays out its own text (it stays there to be clicked, typed
 * in and selected), but with its fill made transparent; this draws every
 * visible letter of it again as points, one per pixel of the glyph, each
 * pixel's colour and coverage carried by its point. At rest a word looks the
 * way the page would have drawn it.
 *
 * When anything changes (a word, a number, a row moving, a panel opening, a
 * whole screen giving way to the next) the page is read again and the points
 * re-form: a point whose pixel is still wanted stays exactly where it is,
 * every new pixel is taken by the nearest point that is no longer wanted and
 * slides there, and what is left over slides to the nearest new pixel and
 * fades as it goes. Nothing cuts in or out. When every point is home the
 * layer stops drawing until the next change.
 *
 * Text in something that moves as a piece (a list scrolling, the plan's
 * board panned or zoomed) belongs to that "mover": when the mover moves, its
 * points move with it at once, so the words never trail behind, and a read
 * afterwards fills in whatever came into view.
 *
 * Points live in device pixels. Drawing is one write per point into an
 * ImageData and one putImageData a frame, which is what makes a hundred
 * thousand of them cheap.
 */

import { dampFor, gauss, rng } from './engine.js';

const K = 0.085;               // spring stiffness: home in about a third of a second
const D = dampFor(K);
const FADE = 1 / 22;           // life lost (or gained) a frame by a point leaving (or arriving)
const MAX_SLIDE = 260;         // px: a pixel with no old point nearer than this condenses where it is
const CAP = 400000;
const FIELDS = ['x', 'y', 'vx', 'vy', 'hx', 'hy', 'col', 'life', 'out', 'mv'];
const TYPES = { x: Float32Array, y: Float32Array, vx: Float32Array, vy: Float32Array, hx: Int32Array, hy: Int32Array, col: Uint32Array, life: Float32Array, out: Uint8Array, mv: Uint16Array };

export class Ink {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.W = 0; this.H = 0; this.dpr = 1;
    this.n = 0;
    this.cap = 0;
    this.alloc(4096);
    this.movers = [];
    this.raf = 0;
    this.calm = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    this.loop = this.loop.bind(this);
    this.r = rng(9001);
  }

  alloc(cap) {
    for (const k of FIELDS) { const B = new TYPES[k](cap); if (this[k]) B.set(this[k].subarray(0, Math.min(this.n, cap))); this[k] = B; }
    this.cap = cap;
  }

  resize(w, h, dpr) {
    const W = Math.round(w * dpr), H = Math.round(h * dpr);
    const moved = W !== this.W || H !== this.H;
    this.w = w; this.h = h; this.dpr = dpr; this.W = W; this.H = H;
    if (!moved) return;
    this.canvas.width = W; this.canvas.height = H;
    this.canvas.style.width = `${w}px`; this.canvas.style.height = `${h}px`;
    this.img = this.ctx.createImageData(W, H);
    this.buf = new Uint32Array(this.img.data.buffer);
    this.n = 0;   // a new size is a new picture: the next read condenses it afresh
  }

  /**
   * The pixels wanted now (see read()). Where no point is near enough to
   * slide in, a pixel condenses where it is; with `pop` (the read came after
   * something scrolled) it is simply there, as text scrolled into view is.
   */
  setHomes({ hx, hy, col, mv, n, movers }, pop = false) {
    n = Math.min(n, CAP);
    const W = this.W, dpr = this.dpr, reach = MAX_SLIDE * dpr;
    this.movers = movers;
    // Points going where a wanted pixel is: they stay.
    let size = 1024; while (size < this.n * 2) size <<= 1;
    const mask = size - 1, hk = new Int32Array(size).fill(-1), hv = new Int32Array(size);
    for (let i = 0; i < this.n; i++) {
      if (this.out[i]) continue;
      const key = this.hy[i] * W + this.hx[i];
      let h = Math.imul(key, 0x9E3779B1) >>> 0 & mask;
      while (hk[h] !== -1 && hk[h] !== key) h = (h + 1) & mask;
      hk[h] = key; hv[h] = i;
    }
    const keep = new Int32Array(n).fill(-1), taken = new Uint8Array(this.n);
    for (let j = 0; j < n; j++) {
      const key = hy[j] * W + hx[j];
      let h = Math.imul(key, 0x9E3779B1) >>> 0 & mask;
      while (hk[h] !== -1 && hk[h] !== key) h = (h + 1) & mask;
      if (hk[h] === key && !taken[hv[h]]) { keep[j] = hv[h]; taken[hv[h]] = 1; }
    }
    // Every other point still showing (leaving ones too) is free to be taken:
    // the new pixels with no point and these pair up, near with near.
    const spare = [];
    for (let i = 0; i < this.n; i++) if (!taken[i] && this.life[i] > 0.05) spare.push(i);
    const want = [];
    for (let j = 0; j < n; j++) if (keep[j] < 0) want.push(j);
    const { from, to } = pairUp(want, (j) => hx[j], (j) => hy[j], spare, (i) => this.x[i], (i) => this.y[i], reach);
    for (let w = 0; w < want.length; w++) if (from[w] >= 0) keep[want[w]] = spare[from[w]];

    const total = n + spare.length;
    const N = {};
    for (const k of FIELDS) N[k] = new TYPES[k](total);
    const r = this.r;
    for (let j = 0; j < n; j++) {
      N.hx[j] = hx[j]; N.hy[j] = hy[j]; N.col[j] = col[j]; N.mv[j] = mv[j];
      const i = keep[j];
      if (i >= 0) {
        N.x[j] = this.x[i]; N.y[j] = this.y[i]; N.vx[j] = this.vx[i]; N.vy[j] = this.vy[i];
        N.life[j] = this.out[i] ? this.life[i] : Math.max(this.life[i], 0.6);
      } else if (pop) {
        N.x[j] = hx[j]; N.y[j] = hy[j]; N.life[j] = 1;
      } else {
        // Nothing near: it condenses out of a little scatter where it is.
        const s = 5 * dpr;
        N.x[j] = hx[j] + gauss(r) * s; N.y[j] = hy[j] + gauss(r) * s; N.life[j] = 0;
      }
    }
    // Points no pixel took: each slides to the nearest new pixel and fades as it goes.
    let m = n;
    spare.forEach((i, q) => {
      if (to[q] === -2) return;   // taken
      N.x[m] = this.x[i]; N.y[m] = this.y[i]; N.vx[m] = this.vx[i]; N.vy[m] = this.vy[i];
      N.col[m] = this.col[i]; N.life[m] = this.life[i]; N.out[m] = 1; N.mv[m] = 0;
      const t = this.out[i] || to[q] < 0 ? -1 : want[to[q]];
      if (pop && !this.out[i]) N.life[m] = 0;   // scrolled out of view: gone with it
      if (t >= 0) { N.hx[m] = hx[t]; N.hy[m] = hy[t]; } else { N.hx[m] = this.hx[i]; N.hy[m] = this.hy[i]; }
      m++;
    });
    if (m > this.cap) { this.n = 0; this.alloc(Math.max(m, this.cap * 2)); }
    for (const k of FIELDS) this[k].set(N[k].subarray(0, m));
    this.n = m;
    this.start();
  }

  /**
   * Something that carries words moved as a piece (a scroll, a pan, a zoom):
   * its words, and the words of whatever moves inside it, go with it now.
   * → whether it was one the last read knew.
   */
  moved(el) {
    const ms = this.movers, i = ms.findIndex((m) => m.el === el);
    if (i < 0) return false;
    const M = ms[i], dpr = this.dpr;
    let map;
    if (M.kind === 'scroll') {
      const dx = (M.sl - el.scrollLeft) * dpr, dy = (M.st - el.scrollTop) * dpr;
      M.sl = el.scrollLeft; M.st = el.scrollTop;
      if (!dx && !dy) return true;
      map = (x, y) => [x + dx, y + dy];
    } else {
      const b = el.getBoundingClientRect();
      const k = M.w > 0 ? b.width / M.w : 1, ox = M.l * dpr, oy = M.t * dpr, nx = b.left * dpr, ny = b.top * dpr;
      M.l = b.left; M.t = b.top; M.w = b.width;
      map = (x, y) => [(x - ox) * k + nx, (y - oy) * k + ny];
    }
    // This mover and every mover inside it.
    const inside = new Uint8Array(ms.length + 1);
    for (let j = 0; j < ms.length; j++) for (let p = j; p >= 0; p = ms[p].parent) if (p === i) { inside[j + 1] = 1; break; }
    for (let j = 0; j < ms.length; j++) {
      if (!inside[j + 1] || j === i) continue;
      const c = ms[j].clip; const [a, b2] = map(c.x0 * dpr, c.y0 * dpr), [e, f] = map(c.x1 * dpr, c.y1 * dpr);
      ms[j].clip = { x0: a / dpr, y0: b2 / dpr, x1: e / dpr, y1: f / dpr };
    }
    for (let p = 0; p < this.n; p++) {
      if (!inside[this.mv[p]]) continue;
      const [x, y] = map(this.x[p], this.y[p]), [hx, hy] = map(this.hx[p], this.hy[p]);
      this.x[p] = x; this.y[p] = y; this.hx[p] = Math.round(hx); this.hy[p] = Math.round(hy);
    }
    this.start();
    return true;
  }

  /** Up to `most` of the points showing, in CSS px, for the next screen to gather in. */
  points(most = 4000) {
    let live = 0;
    for (let i = 0; i < this.n; i++) if (!this.out[i] && this.life[i] > 0.05) live++;
    const step = Math.max(1, live / most), n = Math.min(most, live);
    const x = new Float32Array(n), y = new Float32Array(n), a = new Float32Array(n);
    let k = 0, acc = 0;
    for (let i = 0; i < this.n && k < n; i++) {
      if (this.out[i] || this.life[i] <= 0.05) continue;
      if ((acc += 1) < step) continue;
      acc -= step;
      x[k] = this.x[i] / this.dpr; y[k] = this.y[i] / this.dpr; a[k] = ((this.col[i] >>> 24) / 255) * this.life[i]; k++;
    }
    return { n: k, x, y, a };
  }

  /** Everything goes: the points fade where they are. */
  clear() { for (let i = 0; i < this.n; i++) this.out[i] = 1; this.start(); }

  start() { if (!this.raf) this.raf = requestAnimationFrame(this.loop); }
  stop() { cancelAnimationFrame(this.raf); this.raf = 0; }
  loop() { this.raf = 0; if (this.frame()) this.raf = requestAnimationFrame(this.loop); }

  /** One step and one picture. → whether anything is still moving. */
  frame() {
    const { W, H, buf, dpr } = this;
    if (!buf) return false;
    buf.fill(0);
    // Each mover's window, in device px: its words are not drawn outside it.
    const ms = this.movers, cx0 = new Float32Array(ms.length + 1), cy0 = new Float32Array(ms.length + 1), cx1 = new Float32Array(ms.length + 1).fill(W), cy1 = new Float32Array(ms.length + 1).fill(H);
    ms.forEach((m, j) => { cx0[j + 1] = m.clip.x0 * dpr - 1; cy0[j + 1] = m.clip.y0 * dpr - 1; cx1[j + 1] = m.clip.x1 * dpr + 1; cy1[j + 1] = m.clip.y1 * dpr + 1; });
    let moving = false, live = 0;
    const calm = this.calm;
    for (let i = 0; i < this.n; i++) {
      let x = this.x[i], y = this.y[i];
      const hx = this.hx[i], hy = this.hy[i];
      if (calm) { x = hx; y = hy; this.vx[i] = 0; this.vy[i] = 0; }
      else if (x !== hx || y !== hy || this.vx[i] || this.vy[i]) {
        this.vx[i] = this.vx[i] * D + (hx - x) * K; this.vy[i] = this.vy[i] * D + (hy - y) * K;
        x += this.vx[i]; y += this.vy[i];
        if (Math.abs(hx - x) < 0.3 && Math.abs(hy - y) < 0.3 && Math.abs(this.vx[i]) < 0.08 && Math.abs(this.vy[i]) < 0.08) { x = hx; y = hy; this.vx[i] = 0; this.vy[i] = 0; }
        else moving = true;
      }
      this.x[i] = x; this.y[i] = y;
      let life = this.life[i];
      if (this.out[i]) { life -= calm ? 1 : FADE; if (life > 0) moving = true; }
      else if (life < 1) { life = Math.min(1, life + (calm ? 1 : FADE)); moving = true; }
      this.life[i] = life;
      if (life <= 0) continue;
      live++;
      const v = this.mv[i];
      if (x < cx0[v] || x > cx1[v] || y < cy0[v] || y > cy1[v]) continue;
      const px = Math.round(x), py = Math.round(y);
      if (px < 0 || py < 0 || px >= W || py >= H) continue;
      const c = this.col[i];
      const a = life >= 1 ? c >>> 24 : Math.round((c >>> 24) * life);
      const k = py * W + px;
      // Two points on one pixel (only while moving): the brighter shows.
      if ((buf[k] >>> 24) < a) buf[k] = ((a << 24) | (c & 0xffffff)) >>> 0;
    }
    this.ctx.putImageData(this.img, 0, 0);
    // The ones that have gone are let go of now and then.
    if (!moving || live < this.n * 0.7) this.compact();
    return moving;
  }

  compact() {
    let m = 0;
    for (let i = 0; i < this.n; i++) {
      if (this.life[i] <= 0) continue;
      if (m !== i) for (const k of FIELDS) this[k][m] = this[k][i];
      m++;
    }
    this.n = m;
  }
}

/**
 * Pairs things wanting a point (a) with points to spare (b), near with near:
 * first inside small cells, then what is left inside bigger ones, up to
 * `reach` across. Linear in their number, which a nearest-point search over
 * a sparse spread is not.
 * → from[a] = the b it takes (or -1); to[b] = -2 if taken, else an a in the
 *   same big cell to drift toward while it fades (or -1).
 */
function pairUp(A, ax, ay, B, bx, by, reach) {
  const from = new Int32Array(A.length).fill(-1), to = new Int32Array(B.length).fill(-1);
  let la = A.map((_, k) => k), lb = B.map((_, k) => k);
  for (let G = 12; la.length && lb.length; G *= 4) {
    const cells = new Map();
    const key = (x, y) => Math.floor(x / G) * 100003 + Math.floor(y / G);
    for (const k of la) { const c = key(ax(A[k]), ay(A[k])); let e = cells.get(c); if (!e) cells.set(c, (e = { a: [], b: [] })); e.a.push(k); }
    for (const k of lb) { const c = key(bx(B[k]), by(B[k])); let e = cells.get(c); if (!e) cells.set(c, (e = { a: [], b: [] })); e.b.push(k); }
    const last = G * 4 > reach;
    const na = [], nb = [];
    for (const e of cells.values()) {
      const m = Math.min(e.a.length, e.b.length);
      // In reading order on both sides, so a word re-forms rather than shuffles.
      if (m && e.a.length > 1) e.a.sort((p, q) => ay(A[p]) - ay(A[q]) || ax(A[p]) - ax(A[q]));
      if (m && e.b.length > 1) e.b.sort((p, q) => by(B[p]) - by(B[q]) || bx(B[p]) - bx(B[q]));
      // Spread the pairs over the longer side so neither end bunches up.
      if (e.a.length >= e.b.length) {
        for (let t = 0; t < m; t++) { const k = e.a[Math.floor((t * e.a.length) / m)]; from[k] = e.b[t]; to[e.b[t]] = -2; }
        for (const k of e.a) if (from[k] < 0) na.push(k);
      } else {
        for (let t = 0; t < m; t++) { const q = e.b[Math.floor((t * e.b.length) / m)]; from[e.a[t]] = q; to[q] = -2; }
        for (const q of e.b) if (to[q] !== -2) nb.push(q);
      }
      if (e.a.length >= e.b.length) continue;
      if (last && e.a.length) for (const q of e.b) if (to[q] === -1) to[q] = e.a[q % e.a.length];
    }
    la = na; lb = nb;
    if (last) break;
  }
  return { from, to };
}

/* --------------------------------- reading -------------------------------- */

const PACK = (r, g, b, a) => ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
function parseColor(s) {
  const m = s && s.match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
}
const opaque = (s) => { const c = parseColor(s.backgroundColor); return !!c && c[3] > 0.5; };

/* A number from a few integers, the same every time: the grain of a line
   comes out the same on every read, so a line that has not changed keeps
   every one of its points. */
function hash(a, b, c) {
  let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/* Lines that keep a solid edge (boxes, rings, underlines), and the heads
   whose rule is the strong grain (as condense.css draws them without ink). */
const SOLID = '.cd-step__box, .cal-box, .cd-slider__none, .pl-insert, .cd-link';
const STRONG = '.cd-keys__head, .cd-panel__top';
const PSEUDOS = ['::before', '::after'];

/* The charts, drawn into images: an SVG as it looks on the page, every fill
   and stroke written onto a copy. Made once per look, then drawn each read. */
const pictures = new Map();
const SVG_PROPS = ['fill', 'stroke', 'stroke-width', 'opacity', 'fill-opacity', 'stroke-opacity', 'stroke-dasharray', 'stroke-linecap', 'display', 'visibility'];
function picture(svg, w, h, late) {
  const copy = svg.cloneNode(true);
  const src = [svg, ...svg.querySelectorAll('*')], dst = [copy, ...copy.querySelectorAll('*')];
  src.forEach((el, i) => {
    const cs = getComputedStyle(el), d = dst[i];
    for (const k of SVG_PROPS) d.setAttribute(k, cs.getPropertyValue(k));
    d.removeAttribute('class');
  });
  copy.setAttribute('width', w); copy.setAttribute('height', h);
  copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  copy.removeAttribute('style');
  const key = new XMLSerializer().serializeToString(copy);
  let p = pictures.get(key);
  if (!p) {
    if (pictures.size > 60) pictures.clear();
    const img = new Image();
    p = { img, ready: false };
    img.onload = () => { p.ready = true; late?.(); };
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(key)}`;
    pictures.set(key, p);
  }
  return p.ready ? p.img : null;
}

/**
 * Reads every visible letter under `roots` (and the words in their text
 * fields), every line along an edge, every small mark (a dot, a bar, a box)
 * and every chart into pixels, as the page lays them out now. The marks and
 * charts it drew are tagged data-inked, so the page stops drawing them
 * itself (condense.css); `late` is called when a chart's image is ready.
 *   paper  a canvas to draw on, the screen's size in device pixels
 * → { hx, hy, col, mv, n, movers }: each pixel's place, colour and mover
 *   (0: none, else 1 + its index in movers).
 */
export function read(roots, paper, dpr, late) {
  const W = paper.width, H = paper.height, ctx = paper.getContext('2d', { willReadFrequently: true });
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.textBaseline = 'alphabetic';
  if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';   // every letter is placed where the page put it
  const vw = W / dpr, vh = H / dpr;
  // Every box drawn in, with the mover its words belong to: only these are read back.
  const boxes = [];
  const label = (id, x0, y0, x1, y1) => {
    const X0 = Math.max(0, Math.floor(x0 * dpr) - 3), Y0 = Math.max(0, Math.floor(y0 * dpr) - 3), X1 = Math.min(W, Math.ceil(x1 * dpr) + 3), Y1 = Math.min(H, Math.ceil(y1 * dpr) + 3);
    if (X1 > X0 && Y1 > Y0) boxes.push([X0, Y0, X1, Y1, id]);
  };

  // What is fading in or out is read as it will be once it has.
  const ending = new Map(), pseudoEnding = new Map();
  for (const an of document.getAnimations?.() || []) {
    const t = an.effect?.target;
    if (!t || an.playState === 'finished' || an.playState === 'idle') continue;
    const kf = an.effect.getKeyframes?.() || [];
    const last = kf[kf.length - 1];
    if (!last) continue;
    // A ::before or ::after's own: how it will stand once it has finished.
    if (an.effect.pseudoElement) {
      const key = an.effect.pseudoElement.replace(/^:+/, '::');
      let m = pseudoEnding.get(t);
      if (!m) pseudoEnding.set(t, (m = {}));
      const e = m[key] || (m[key] = {});
      if ('opacity' in last && last.opacity !== '') e.opacity = Number(last.opacity);
      if ('transform' in last && last.transform !== '') e.transform = last.transform;
      continue;
    }
    if (!kf.some((f) => 'opacity' in f)) continue;
    ending.set(t, last.opacity != null && last.opacity !== '' ? Number(last.opacity) : 1);
  }

  const styles = new Map(), alphas = new Map(), clips = new Map(), metrics = new Map(), scales = new Map(), moverOfEl = new Map();
  const movers = [];
  const styleOf = (el) => { let s = styles.get(el); if (!s) styles.set(el, (s = getComputedStyle(el))); return s; };
  let root = null;
  // How opaque an element ends up, all the way up to the root.
  const alphaOf = (el) => {
    if (!el || el === root.parentElement) return 1;
    let a = alphas.get(el);
    if (a === undefined) {
      const s = styleOf(el), end = ending.get(el);
      a = (s.visibility === 'hidden' || s.display === 'none' ? 0 : end != null ? end : Number(s.opacity)) * alphaOf(el.parentElement);
      alphas.set(el, a);
    }
    return a;
  };
  // The box an element's contents are cut to by the ones round it that clip.
  const clipOf = (el) => {
    if (!el || el === root.parentElement) return { x0: 0, y0: 0, x1: vw, y1: vh };
    let c = clips.get(el);
    if (!c) {
      const up = clipOf(el.parentElement), s = styleOf(el);
      if (s.overflowX !== 'visible' || s.overflowY !== 'visible') {
        const b = el.getBoundingClientRect();
        c = { x0: Math.max(up.x0, s.overflowX !== 'visible' ? b.left : -1e9), y0: Math.max(up.y0, s.overflowY !== 'visible' ? b.top : -1e9), x1: Math.min(up.x1, s.overflowX !== 'visible' ? b.right : 1e9), y1: Math.min(up.y1, s.overflowY !== 'visible' ? b.bottom : 1e9) };
      } else c = up;
      clips.set(el, c);
    }
    return c;
  };
  // The nearest thing round an element that moves its words as a piece: a
  // box that scrolls, or one the page moves by setting its transform.
  const moverOf = (el) => {
    if (!el || el === root) return 0;
    let id = moverOfEl.get(el);
    if (id === undefined) {
      const s = styleOf(el);
      const scrolls = (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight) || (/(auto|scroll)/.test(s.overflowX) && el.scrollWidth > el.clientWidth);
      if (scrolls || el.style.transform) {
        const parent = moverOf(el.parentElement) - 1;
        const b = el.getBoundingClientRect();
        movers.push({ el, kind: scrolls ? 'scroll' : 'move', sl: el.scrollLeft, st: el.scrollTop, l: b.left, t: b.top, w: b.width, clip: scrolls ? clipOf(el) : clipOf(el.parentElement), parent });
        id = movers.length;
      } else id = moverOf(el.parentElement);
      moverOfEl.set(el, id);
    }
    return id;
  };
  // How much the page has scaled an element (the plan's board, zoomed).
  const scaleOf = (el) => {
    let k = scales.get(el);
    if (k === undefined) {
      const w = el.offsetWidth;
      k = w > 0 ? el.getBoundingClientRect().width / w : 1;
      if (!(Math.abs(k - 1) > 0.02) || !isFinite(k)) k = 1;
      scales.set(el, k);
    }
    return k;
  };
  const fontOf = (s) => `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
  const metricOf = (font) => {
    let m = metrics.get(font);
    if (!m) { ctx.font = font; const t = ctx.measureText('Hg…'); m = { asc: t.fontBoundingBoxAscent, desc: t.fontBoundingBoxDescent, ell: ctx.measureText('…').width }; metrics.set(font, m); }
    return m;
  };
  const cased = (t, tt) => (tt === 'uppercase' ? t.toUpperCase() : tt === 'lowercase' ? t.toLowerCase() : t);
  // Something opaque of the screen's own in front of this spot (a popover, a panel) hides it.
  const covered = (el, x, y) => {
    const hit = document.elementFromPoint(x, y);
    if (!hit || !root.contains(hit)) return false;
    for (let h = hit; h && h !== root && !h.contains(el); h = h.parentElement) if (opaque(styleOf(h))) return true;
    return false;
  };
  const draw = (t, x, base, k) => {
    if (k === 1) { ctx.fillText(t, x, base); return; }
    ctx.save(); ctx.translate(x, base); ctx.scale(k, k); ctx.fillText(t, 0, 0); ctx.restore();
  };
  const range = document.createRange();
  const inked = new Set(), grounds = new Set(), handled = [];
  // The first or last stretch of an element's own words.
  const textEnd = (el, first) => {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node = null;
    for (let t = w.nextNode(); t; t = w.nextNode()) if (t.data.trim()) { node = t; if (first) break; }
    if (!node) return null;
    range.selectNodeContents(node);
    const rs = range.getClientRects();
    return rs.length ? rs[first ? 0 : rs.length - 1] : null;
  };
  // What a box is filled with: its colour, gradients that are one colour end
  // to end (strokes), and rings of shadow with no blur. Null when it is
  // filled some way not drawn here.
  const fillsOf = (st, w, h, k) => {
    const px = (v) => (parseFloat(v) || 0) * k;
    const fills = [];
    const pr = st.borderTopLeftRadius, rad = pr.endsWith('%') ? Math.min(w, h) / 2 : Math.min(px(pr), w / 2, h / 2);
    const bg = parseColor(st.backgroundColor);
    if (bg && bg[3] > 0) fills.push({ c: bg, x: 0, y: 0, w, h, r: rad });
    if (st.backgroundImage !== 'none') {
      const layers = st.backgroundImage.split(/,\s*(?=linear-gradient|radial-gradient|url|conic-gradient|repeating|image-set|cross-fade|none)/);
      const pos = st.backgroundPosition.split(/,\s*/), size = st.backgroundSize.split(/,\s*/);
      for (let i = 0; i < layers.length; i++) {
        if (layers[i].trim() === 'none') continue;
        const g = /^linear-gradient\((rgba?\([^)]*\)),\s*(rgba?\([^)]*\))\)$/.exec(layers[i].trim());
        if (!g || g[1] !== g[2]) return null;
        const c = parseColor(g[1]);
        if (!c) return null;
        const [sw, sh = 'auto'] = (size[i % size.length] || 'auto').split(' ');
        const len = (v, full) => (v === 'auto' ? full : v.endsWith('%') ? (parseFloat(v) / 100) * full : px(v));
        const lw = len(sw, w), lh = len(sh, h);
        const [qx, qy = '50%'] = (pos[i % pos.length] || '0% 0%').split(' ');
        const at = (v, room) => (v.endsWith('%') ? (parseFloat(v) / 100) * room : /^-?[\d.]+px$/.test(v) ? px(v) : NaN);
        const lx = at(qx, w - lw), ly = at(qy, h - lh);
        if (!isFinite(lx) || !isFinite(ly)) return null;
        if (c[3] > 0) fills.push({ c, x: lx, y: ly, w: lw, h: lh, r: 0 });
      }
    }
    if (st.boxShadow !== 'none') {
      for (const one of st.boxShadow.split(/,\s*(?![^(]*\))/)) {
        const m = /^(rgba?\([^)]*\))\s+(-?[\d.]+)px\s+(-?[\d.]+)px\s+([\d.]+)px\s+(-?[\d.]+)px(\s+inset)?$/.exec(one.trim());
        if (!m || +m[2] !== 0 || +m[3] !== 0 || +m[4] !== 0) return null;
        const c = parseColor(m[1]), sp = +m[5] * k;
        if (c && c[3] > 0 && sp > 0) fills.push({ c, x: 0, y: 0, w, h, r: rad, ring: m[6] ? sp : -sp });
      }
    }
    return fills;
  };
  const paint = (fills, x0, y0, a) => {
    for (const f of fills) {
      ctx.fillStyle = `rgba(${f.c[0]},${f.c[1]},${f.c[2]},${f.c[3] * a})`;
      ctx.beginPath();
      const box = (x, y, w, h, r) => { if (r > 0.5 && ctx.roundRect) ctx.roundRect(x, y, w, h, Math.min(r, w / 2, h / 2)); else ctx.rect(x, y, w, h); };
      if (!f.ring) { box(x0 + f.x, y0 + f.y, f.w, f.h, f.r); ctx.fill(); continue; }
      // A ring: inside the box's edge (inset) or round it.
      const o = Math.max(0, -f.ring), i = Math.max(0, f.ring);
      box(x0 - o, y0 - o, f.w + 2 * o, f.h + 2 * o, f.r + o);
      if (f.w - 2 * i > 0 && f.h - 2 * i > 0) box(x0 + i, y0 + i, f.w - 2 * i, f.h - 2 * i, Math.max(0, f.r - i));
      ctx.fill('evenodd');
    }
  };
  // A ::before or ::after: its box where the page puts it, its fill, its
  // solid gradient strokes, its words. False when it is drawn some way not
  // understood here (the page then keeps drawing it).
  const pseudo = (el, pe, ps, s, b, k, a, mv) => {
    const end = pseudoEnding.get(el)?.[pe] || {};
    const pa = (ps.visibility === 'hidden' ? 0 : end.opacity != null ? end.opacity : Number(ps.opacity)) * a;
    const px = (v) => (parseFloat(v) || 0) * k;
    const words = /^"(.*)"$/.exec(ps.content)?.[1] ?? '';
    let x0, y0, w = px(ps.width), h = px(ps.height);
    if (ps.position === 'absolute') {
      if (s.position === 'static') return false;   // placed against something further out
      const L = b.left + px(s.borderLeftWidth), T = b.top + px(s.borderTopWidth), R = b.right - px(s.borderRightWidth), B = b.bottom - px(s.borderBottomWidth);
      x0 = (ps.left !== 'auto' ? L + px(ps.left) : R - px(ps.right) - w) + px(ps.marginLeft);
      y0 = (ps.top !== 'auto' ? T + px(ps.top) : B - px(ps.bottom) - h) + px(ps.marginTop);
    } else if ((ps.position === 'static' || ps.position === 'relative') && /flex|grid/.test(s.display) && !words) {
      // An item of a row or grid: first or last in its content box.
      const L = b.left + px(s.borderLeftWidth) + px(s.paddingLeft), R = b.right - px(s.borderRightWidth) - px(s.paddingRight);
      const T = b.top + px(s.borderTopWidth) + px(s.paddingTop), B = b.bottom - px(s.borderBottomWidth) - px(s.paddingBottom);
      x0 = pe === '::before' ? L + px(ps.marginLeft) : R - px(ps.marginRight) - w;
      y0 = s.alignItems === 'flex-start' || s.alignItems === 'start' ? T + px(ps.marginTop) : s.alignItems === 'flex-end' || s.alignItems === 'end' ? B - h - px(ps.marginBottom) : T + (B - T - h) / 2;
    } else if (ps.position === 'static' || ps.position === 'relative') {
      const r = textEnd(el, pe === '::before');
      if (!r) return false;
      if (words) {
        // Words set beside the element's own: drawn on the same line.
        if (pa < 0.02) return true;
        const c = parseColor(ps.color);
        if (!c) return false;
        ctx.font = fontOf(ps);
        const m = metricOf(ctx.font), t = cased(words, ps.textTransform);
        if ('letterSpacing' in ctx) ctx.letterSpacing = ps.letterSpacing === 'normal' ? '0px' : ps.letterSpacing;
        const tw = ctx.measureText(t).width * k;
        const left = pe === '::before' ? r.left - tw : r.right, base = r.top + (r.height - (m.asc + m.desc) * k) / 2 + m.asc * k;
        ctx.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},${c[3] * pa})`;
        draw(t, left, base, k);
        if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
        label(mv, left, r.top, left + tw, r.bottom);
        return true;
      }
      if (ps.display !== 'inline-block' && ps.display !== 'block') return false;
      x0 = pe === '::before' ? r.left - px(ps.marginRight) - w : r.right + px(ps.marginLeft);
      y0 = r.top + (r.height - h) / 2 - px(ps.marginBottom) / 2 + px(ps.marginTop) / 2;
    } else return false;
    if (!(w > 0 && h > 0) || pa < 0.02) return true;

    const fills = fillsOf(ps, w, h, k);
    if (!fills) return false;
    if (!fills.length) return !words;

    // As it will stand once a change under way has finished (an underline drawing out).
    const tf = end.transform != null ? end.transform : ps.transform;
    let mx = null;
    if (tf && tf !== 'none') { try { mx = new DOMMatrix(tf); } catch { return false; } }
    ctx.save();
    if (mx) {
      const [ox, oy] = ps.transformOrigin.split(' ').map((v) => px(v));
      ctx.translate(x0 + ox, y0 + oy);
      ctx.transform(mx.a, mx.b, mx.c, mx.d, mx.e * k, mx.f * k);
      ctx.translate(-(x0 + ox), -(y0 + oy));
    }
    paint(fills, x0, y0, pa);
    ctx.restore();
    const grow = mx ? Math.max(Math.abs(mx.a), Math.abs(mx.d), 1) : 1;
    const cx = x0 + w / 2, cy = y0 + h / 2;
    label(mv, cx - (w / 2) * grow - 1, cy - (h / 2) * grow - 1, cx + (w / 2) * grow + 1, cy + (h / 2) * grow + 1);
    return true;
  };
  const cutTo = (c) => { ctx.save(); ctx.beginPath(); ctx.rect(c.x0, c.y0, c.x1 - c.x0, c.y1 - c.y0); ctx.clip(); };

  for (root of roots) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.data;
      if (!text.trim()) continue;
      const el = node.parentElement;
      if (!el || el.closest('textarea, [contenteditable], script, style, svg, [data-ink-skip]')) continue;
      const a = alphaOf(el);
      if (a < 0.02) continue;
      const s = styleOf(el), c = parseColor(s.color);
      if (!c || c[3] * a < 0.02) continue;
      const clip = clipOf(el), k = scaleOf(el), mv = moverOf(el);
      ctx.font = fontOf(s);
      const m = metricOf(ctx.font);
      ctx.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},${c[3] * a})`;
      const ls = s.letterSpacing === 'normal' ? 0 : parseFloat(s.letterSpacing) || 0;
      const baseOf = (r) => r.top + (r.height - (m.asc + m.desc) * k) / 2 + m.asc * k;
      const clipped = (r) => r.left < clip.x0 || r.right > clip.x1 || r.top < clip.y0 || r.bottom > clip.y1;
      const inClip = (r) => !(r.width <= 0 || r.right < clip.x0 || r.left > clip.x1 || r.bottom < clip.y0 || r.top > clip.y1);
      const cutTo = () => { ctx.save(); ctx.beginPath(); ctx.rect(clip.x0, clip.y0, clip.x1 - clip.x0, clip.y1 - clip.y0); ctx.clip(); };
      // A line cut short with an ellipsis: where the cut comes, and whether it does.
      let ellEl = null;
      for (let e = el; e && e !== root; e = e.parentElement) { const es = styleOf(e); if (es.textOverflow === 'ellipsis' && es.overflowX !== 'visible') { ellEl = e; break; } }
      let ellCut = ellEl ? ellEl.getBoundingClientRect().right - (parseFloat(styleOf(ellEl).paddingRight) || 0) - (parseFloat(styleOf(ellEl).borderRightWidth) || 0) : null;
      if (ellCut != null) {
        // Cut short only if the words run past the edge.
        range.selectNodeContents(node);
        const rs = range.getClientRects();
        let far = -Infinity;
        for (const q of rs) far = Math.max(far, q.right);
        if (!(far > ellCut + 0.5)) ellCut = null;
      }

      // On one line and as wide as the page made it: drawn in one go.
      let a0 = 0, a1 = text.length;
      while (a0 < a1 && /\s/.test(text[a0])) a0++;
      while (a1 > a0 && /\s/.test(text[a1 - 1])) a1--;
      range.setStart(node, a0); range.setEnd(node, a1);
      const runs = range.getClientRects();
      if (runs.length === 1) {
        const r = runs[0];
        if (!inClip(r)) continue;
        const run = cased(text.slice(a0, a1), s.textTransform).replace(/\s+/g, ' ');
        if ('letterSpacing' in ctx) ctx.letterSpacing = `${ls}px`;
        const wide = ctx.measureText(run).width * k;
        if ((ellCut == null || r.right <= ellCut) && Math.abs(wide - r.width) <= Math.max(1, r.width * 0.01)) {
          if (!covered(el, Math.min(vw - 1, r.left + Math.min(r.width / 2, 6)), Math.min(vh - 1, r.top + r.height / 2))) {
            const cut = clipped(r);
            if (cut) cutTo();
            draw(run, r.left, baseOf(r), k);
            if (cut) ctx.restore();
            label(mv, r.left, r.top, r.right, r.bottom);
          }
          if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
          continue;
        }
        if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
      }
      // Otherwise (wrapped, cut short, or measured differently): word by
      // word, and letter by letter within a word that will not measure up.
      let checked = false, last = null, stop = false;
      const place = (t, r) => {
        if (!checked) { checked = true; if (covered(el, Math.min(vw - 1, r.left + Math.min(r.width / 2, 6)), Math.min(vh - 1, r.top + r.height / 2))) { stop = true; return; } }
        const base = baseOf(r), cut = clipped(r);
        if (cut) cutTo();
        draw(t, r.left, base, k);
        if (cut) ctx.restore();
        label(mv, r.left, r.top, r.right, r.bottom);
        last = { right: r.right, base, top: r.top, bottom: r.bottom };
      };
      const letters = (i0, i1) => {
        for (let i = i0; i < i1 && !stop;) {
          const cp = text.codePointAt(i), len = cp > 0xffff ? 2 : 1;
          range.setStart(node, i); range.setEnd(node, i + len); i += len;
          const rects = range.getClientRects();
          if (!rects.length || !inClip(rects[0])) continue;
          const r = rects[0];
          if (ellCut != null && r.right > ellCut - m.ell * k) {
            if (last) { draw('…', last.right, last.base, k); label(mv, last.right, last.top, last.right + m.ell * k, last.bottom); }
            stop = true; return;
          }
          place(cased(String.fromCodePoint(cp), s.textTransform), r);
        }
      };
      const words = /\S+/g;
      for (let w = words.exec(text); w && !stop; w = words.exec(text)) {
        const i0 = w.index, i1 = i0 + w[0].length;
        range.setStart(node, i0); range.setEnd(node, i1);
        const rects = range.getClientRects();
        if (rects.length === 1) {
          const r = rects[0];
          if (!inClip(r)) continue;
          const t = cased(w[0], s.textTransform);
          if ('letterSpacing' in ctx) ctx.letterSpacing = `${ls}px`;
          const fits = (ellCut == null || r.right <= ellCut - m.ell * k) && Math.abs(ctx.measureText(t).width * k - r.width) <= Math.max(1, r.width * 0.02);
          if (fits) { place(t, r); if ('letterSpacing' in ctx) ctx.letterSpacing = '0px'; continue; }
          if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
        }
        letters(i0, i1);
      }
    }

    // Text fields: what is typed, or the hint when nothing is.
    for (const f of root.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=color]):not([type=file])')) {
      const a = alphaOf(f);
      if (a < 0.02) continue;
      const s = styleOf(f);
      const value = f.value, hint = !value && f.placeholder;
      const t = value ? (f.type === 'password' ? '•'.repeat(value.length) : value) : hint;
      if (!t) continue;
      const c = parseColor(hint ? getComputedStyle(f, '::placeholder').color : s.color);
      if (!c) continue;
      const b = f.getBoundingClientRect();
      if (b.width <= 0 || b.bottom < 0 || b.top > vh) continue;
      const clip = clipOf(f.parentElement), k = scaleOf(f), mv = moverOf(f.parentElement);
      const x0 = Math.max(clip.x0, b.left + (parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft)) * k), x1 = Math.min(clip.x1, b.right - (parseFloat(s.borderRightWidth) + parseFloat(s.paddingRight)) * k);
      const y0 = b.top + (parseFloat(s.borderTopWidth) + parseFloat(s.paddingTop)) * k, y1 = b.bottom - (parseFloat(s.borderBottomWidth) + parseFloat(s.paddingBottom)) * k;
      if (x1 <= x0) continue;
      ctx.font = fontOf(s);
      const m = metricOf(ctx.font);
      if ('letterSpacing' in ctx) ctx.letterSpacing = s.letterSpacing === 'normal' ? '0px' : s.letterSpacing;
      ctx.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},${c[3] * a})`;
      ctx.save(); ctx.beginPath(); ctx.rect(x0, Math.max(clip.y0, y0 - 2), x1 - x0, Math.min(clip.y1, y1 + 2) - Math.max(clip.y0, y0 - 2)); ctx.clip();
      const left = s.textAlign === 'center' ? x0 + (x1 - x0 - ctx.measureText(t).width * k) / 2 : s.textAlign === 'right' || s.textAlign === 'end' ? x1 - ctx.measureText(t).width * k : x0 - (value ? f.scrollLeft * k : 0);
      draw(t, left, y0 + (y1 - y0 - (m.asc + m.desc) * k) / 2 + m.asc * k, k);
      ctx.restore();
      if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
      label(mv, x0, y0, x1, y1);
    }

    // Edges, marks and charts.
    const all = [root, ...root.querySelectorAll('*')];   // its own edges too
    // Opaque panels laid over the screen hide what is under them.
    const over = [];
    for (const el of all) {
      const s = styleOf(el);
      if (s.position === 'static' || s.position === 'relative' || !opaque(s)) continue;
      const b = el.getBoundingClientRect();
      if (b.width * b.height > 1500) over.push({ el, b });
    }
    const under = (el, x, y) => over.some((o) => o.el !== el && !o.el.contains(el) && !el.contains(o.el) && x >= o.b.left && x <= o.b.right && y >= o.b.top && y <= o.b.bottom && (o.el.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING));
    for (const el of all) {
      if (el instanceof SVGElement && !(el instanceof SVGSVGElement)) continue;
      const a = alphaOf(el);
      if (a < 0.02) continue;
      const b = el.getBoundingClientRect();
      if (b.width <= 0 || b.height <= 0) continue;
      const clip = clipOf(el.parentElement);
      if (b.right < clip.x0 || b.left > clip.x1 || b.bottom < clip.y0 || b.top > clip.y1) continue;
      if (b.right < 0 || b.left > vw || b.bottom < 0 || b.top > vh) continue;
      if (under(el, b.left + b.width / 2, b.top + b.height / 2)) continue;
      const s = styleOf(el), k = scaleOf(el);
      // Its own box moves with what holds it (a scroller's own edges do not scroll).
      let mv = moverOf(el);
      if (mv && movers[mv - 1].el === el) mv = moverOf(el.parentElement);
      const cut = b.left < clip.x0 || b.right > clip.x1 || b.top < clip.y0 || b.bottom > clip.y1;
      if (cut) cutTo(clip);

      if (el instanceof SVGSVGElement) {
        const img = picture(el, Math.round(b.width * dpr), Math.round(b.height * dpr), late);
        if (img) {
          ctx.globalAlpha = a; ctx.drawImage(img, b.left, b.top, b.width, b.height); ctx.globalAlpha = 1;
          label(mv, b.left, b.top, b.right, b.bottom);
          inked.add(el);
        }
        if (cut) ctx.restore();
        continue;
      }

      // A small mark with nothing in it (a dot, a bar, a knob), a thin bar
      // with its fill inside, or the faint ground of a box and the strokes
      // on it.
      const fills = s.backgroundColor === 'rgba(0, 0, 0, 0)' && s.backgroundImage === 'none' && s.boxShadow === 'none' ? null : fillsOf(s, b.width, b.height, k);
      if (fills && fills.length) {
        const bare = !el.textContent.trim() && !/^(INPUT|TEXTAREA|CANVAS|IMG|VIDEO|SELECT|BUTTON)$/.test(el.tagName);
        const small = b.width * b.height <= 3000 || Math.min(b.width, b.height) <= 4;
        const mark = bare && small && (!el.firstElementChild || (Math.min(b.width, b.height) <= 4 && !el.querySelector('svg, canvas, img, video, input, textarea, select, button')));
        // A box's ground is drawn only while it is faint: a dark, solid one
        // is there to hide what is under it, and the page keeps it.
        const ground = !mark && s.boxShadow === 'none' && (parseColor(s.backgroundColor)?.[3] ?? 0) <= 0.5;
        if (mark || ground) {
          paint(fills, b.left, b.top, a);
          label(mv, b.left, b.top, b.right, b.bottom);
          (mark ? inked : grounds).add(el);
        }
      }

      // Its edges.
      const sides = [['Top', 0], ['Right', 1], ['Bottom', 2], ['Left', 3]].map(([n, i]) => {
        const w = parseFloat(s[`border${n}Width`]) || 0, c = w > 0 && s[`border${n}Style`] !== 'none' ? parseColor(s[`border${n}Color`]) : null;
        return c && c[3] > 0 ? { i, w: w * k, c } : null;
      });
      if (sides.some(Boolean)) {
        if (el.matches(SOLID)) {
          const all4 = sides.every(Boolean), rad = parseFloat(s.borderTopLeftRadius) || 0, round = s.borderTopLeftRadius.endsWith('%') || rad > 0;
          if (all4 && round && ctx.roundRect) {
            const w = sides[0].w, c = sides[0].c, rr = s.borderTopLeftRadius.endsWith('%') ? Math.min(b.width, b.height) / 2 : rad * k;
            ctx.strokeStyle = `rgba(${c[0]},${c[1]},${c[2]},${c[3] * a})`; ctx.lineWidth = w;
            ctx.beginPath(); ctx.roundRect(b.left + w / 2, b.top + w / 2, b.width - w, b.height - w, Math.max(0, rr - w / 2)); ctx.stroke();
          } else {
            for (const sd of sides) {
              if (!sd) continue;
              ctx.fillStyle = `rgba(${sd.c[0]},${sd.c[1]},${sd.c[2]},${sd.c[3] * a})`;
              if (sd.i === 0) ctx.fillRect(b.left, b.top, b.width, sd.w);
              else if (sd.i === 2) ctx.fillRect(b.left, b.bottom - sd.w, b.width, sd.w);
              else if (sd.i === 3) ctx.fillRect(b.left, b.top, sd.w, b.height);
              else ctx.fillRect(b.right - sd.w, b.top, sd.w, b.height);
            }
          }
        } else {
          // A grained line: every pixel along it lit, each a little brighter
          // or dimmer, and now and then a point just off it, so it reads as a
          // solid line made of points.
          const peak = el.matches(STRONG) ? 1 : 0.7;
          for (const sd of sides) {
            if (!sd) continue;
            const flat = sd.i === 0 || sd.i === 2;
            const len = Math.round(flat ? b.width : b.height), w = Math.max(1, Math.round(sd.w));
            const at = Math.round(sd.i === 0 ? b.top : sd.i === 2 ? b.bottom - w : sd.i === 3 ? b.left : b.right - w);
            const start = Math.round(flat ? b.left : b.top), seed = len * 4 + sd.i;
            ctx.fillStyle = `rgb(${sd.c[0]},${sd.c[1]},${sd.c[2]})`;
            for (let q = 0; q < len; q++) {
              const r1 = hash(q, seed, 1), r3 = hash(q, seed, 3);
              const u = q / 73;
              const wave = 0.86 + 0.1 * Math.sin(u * 6.283 + seed) + 0.04 * Math.sin(u * 17.1 + seed * 0.7);
              ctx.globalAlpha = Math.min(1, peak * (0.7 + 0.3 * r3) * wave) * a;
              if (flat) ctx.fillRect(start + q, at, 1, w); else ctx.fillRect(at, start + q, w, 1);
              if (r1 < 0.08) {   // a stray point beside the line
                const side = r1 < 0.04 ? -1 : w;
                ctx.globalAlpha = peak * 0.35 * a;
                if (flat) ctx.fillRect(start + q, at + side, 1, 1); else ctx.fillRect(at + side, start + q, 1, 1);
              }
            }
            ctx.globalAlpha = 1;
          }
        }
        label(mv, b.left - 2, b.top - 2, b.right + 2, b.bottom + 2);
      }
      if (cut) ctx.restore();

      // Its ::before and ::after.
      for (const pe of PSEUDOS) {
        const ps = getComputedStyle(el, pe);
        if (ps.content === 'none' || ps.content === 'normal' || ps.display === 'none') continue;
        if (pseudo(el, pe, ps, s, b, k, a, mv)) handled.push([el, pe]);
      }
    }
  }

  // What was drawn here is no longer drawn by the page; what no longer is, is again.
  for (const el of paper.inked || []) if (!inked.has(el)) el.removeAttribute('data-inked');
  for (const el of inked) if (!el.hasAttribute('data-inked')) el.setAttribute('data-inked', '');
  paper.inked = inked;
  for (const el of paper.grounds || []) if (!grounds.has(el)) el.removeAttribute('data-ink-bg');
  for (const el of grounds) if (!el.hasAttribute('data-ink-bg')) el.setAttribute('data-ink-bg', '');
  paper.grounds = grounds;
  const marks = new Map();
  for (const [el, pe] of handled) marks.set(el, (marks.get(el) || '') + (pe === '::before' ? 'b' : 'a'));
  for (const el of paper.pseudos || []) if (!marks.has(el)) el.removeAttribute('data-ink-pseudo');
  for (const [el, v] of marks) if (el.getAttribute('data-ink-pseudo') !== v) el.setAttribute('data-ink-pseudo', v);
  paper.pseudos = [...marks.keys()];

  // The pixels drawn become the points: each box read back on its own, a
  // pixel two boxes share taken once.
  if (!paper.seen || paper.seen.length !== W * H) paper.seen = new Uint8Array(W * H);
  const seen = paper.seen;
  let cap = 4096, n = 0;
  let hx = new Int32Array(cap), hy = new Int32Array(cap), col = new Uint32Array(cap), mv = new Uint16Array(cap);
  const more = () => {
    cap *= 2;
    const g = (A, T) => { const B = new T(cap); B.set(A); return B; };
    hx = g(hx, Int32Array); hy = g(hy, Int32Array); col = g(col, Uint32Array); mv = g(mv, Uint16Array);
  };
  for (const [X0, Y0, X1, Y1, id] of boxes) {
    const bw = X1 - X0, data = ctx.getImageData(X0, Y0, bw, Y1 - Y0).data;
    for (let y = Y0, k = 0; y < Y1; y++) {
      const row = y * W;
      for (let x = X0; x < X1; x++, k += 4) {
        if (data[k + 3] <= 10 || seen[row + x]) continue;
        seen[row + x] = 1;
        if (n === cap) { if (cap >= CAP) continue; more(); }
        hx[n] = x; hy[n] = y; mv[n] = id; col[n] = PACK(data[k], data[k + 1], data[k + 2], data[k + 3]); n++;
      }
    }
  }
  for (const [X0, Y0, X1, Y1] of boxes) for (let y = Y0; y < Y1; y++) seen.fill(0, y * W + X0, y * W + X1);
  return { hx, hy, col, mv, n, movers };
}
