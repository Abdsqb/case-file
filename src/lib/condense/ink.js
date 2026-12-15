/**
 * ink.js — the screen's words, drawn in points.
 *
 * The page still lays out its own text (it stays there to be clicked, typed
 * in and selected), but with its fill made transparent; this draws every
 * visible letter of it again as points, one per pixel of the glyph, each
 * pixel's colour and coverage carried by its point. At rest a word looks the
 * way the page would have drawn it.
 *
 * When anything changes (a word, a number, a row moving, a panel opening) the
 * page is read again and the points re-form: a point whose pixel is still
 * wanted stays exactly where it is, every new pixel is taken by the nearest
 * point that is no longer wanted and slides there, and what is left over
 * slides to the nearest new pixel and fades as it goes. Nothing cuts in or
 * out. When every point is home the layer stops drawing until the next change.
 *
 * Points live in device pixels. Drawing is one write per point into an
 * ImageData and one putImageData a frame, which is what makes a hundred
 * thousand of them cheap.
 */

import { dampFor, gauss, rng } from './engine.js';
import { nearest } from './handoff.js';

const K = 0.085;               // spring stiffness: home in about a third of a second
const D = dampFor(K);
const FADE = 1 / 22;           // life lost (or gained) a frame by a point leaving (or arriving)
const MAX_SLIDE = 260;         // px: a pixel with no old point nearer than this condenses where it is
const CAP = 400000;

export class Ink {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.W = 0; this.H = 0; this.dpr = 1;
    this.n = 0;
    this.alloc(4096);
    this.raf = 0;
    this.calm = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    this.loop = this.loop.bind(this);
    this.r = rng(9001);
  }

  alloc(cap) {
    const grow = (A, T) => { const B = new T(cap); if (A) B.set(A.subarray(0, Math.min(A.length, cap))); return B; };
    this.x = grow(this.x, Float32Array); this.y = grow(this.y, Float32Array);
    this.vx = grow(this.vx, Float32Array); this.vy = grow(this.vy, Float32Array);
    this.hx = grow(this.hx, Int32Array); this.hy = grow(this.hy, Int32Array);
    this.col = grow(this.col, Uint32Array);       // 0xAABBGGRR, as ImageData wants it
    this.life = grow(this.life, Float32Array);    // 1 home; rising from 0 arriving; falling to 0 leaving
    this.out = grow(this.out, Uint8Array);        // 1: leaving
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
   * The pixels wanted now: hx, hy (device px), col (0xAABBGGRR), n of them.
   * Where no point is near enough to slide in, a pixel condenses where it is.
   */
  setHomes({ hx, hy, col, n }) {
    n = Math.min(n, CAP);
    const W = this.W;
    // Points still wanted where they are going, by the pixel they are going to.
    const byHome = new Map();
    for (let i = 0; i < this.n; i++) if (!this.out[i]) byHome.set(this.hy[i] * W + this.hx[i], i);
    const keep = new Int32Array(n).fill(-1), taken = new Uint8Array(this.n);
    for (let j = 0; j < n; j++) {
      const i = byHome.get(hy[j] * W + hx[j]);
      if (i !== undefined) { keep[j] = i; taken[i] = 1; }
    }
    // What is left on both sides: new pixels with no point, points with no pixel.
    const spareIdx = [];
    for (let i = 0; i < this.n; i++) if (!taken[i] && !this.out[i] && this.life[i] > 0.05) spareIdx.push(i);
    const sx = new Float32Array(spareIdx.length), sy = new Float32Array(spareIdx.length);
    spareIdx.forEach((i, q) => { sx[q] = this.x[i]; sy[q] = this.y[i]; });
    const toSpare = nearest(sx, sy, spareIdx.length);

    // The new set of points: every wanted pixel, then the ones leaving.
    const total = n + spareIdx.length + this.countLeaving();
    const N = {
      x: new Float32Array(total), y: new Float32Array(total), vx: new Float32Array(total), vy: new Float32Array(total),
      hx: new Int32Array(total), hy: new Int32Array(total), col: new Uint32Array(total), life: new Float32Array(total), out: new Uint8Array(total),
    };
    const usedSpare = new Uint8Array(spareIdx.length);
    const r = this.r;
    for (let j = 0; j < n; j++) {
      N.hx[j] = hx[j]; N.hy[j] = hy[j]; N.col[j] = col[j];
      const i = keep[j];
      if (i >= 0) { N.x[j] = this.x[i]; N.y[j] = this.y[i]; N.vx[j] = this.vx[i]; N.vy[j] = this.vy[i]; N.life[j] = Math.max(this.life[i], 0.6); continue; }
      const q = toSpare(hx[j], hy[j], MAX_SLIDE * this.dpr);
      if (q >= 0 && Math.hypot(sx[q] - hx[j], sy[q] - hy[j]) < MAX_SLIDE * this.dpr) {
        // Taken by the nearest point no longer wanted: it slides here.
        const i2 = spareIdx[q];
        N.x[j] = sx[q]; N.y[j] = sy[q]; N.vx[j] = this.vx[i2]; N.vy[j] = this.vy[i2]; N.life[j] = Math.max(0.6, this.life[i2]);
        usedSpare[q] = 1;
      } else {
        // Nothing near: it condenses out of a little scatter where it is.
        const s = 5 * this.dpr;
        N.x[j] = hx[j] + gauss(r) * s; N.y[j] = hy[j] + gauss(r) * s; N.life[j] = 0;
      }
    }
    let m = n;
    // Points no pixel wants: each slides to the nearest new pixel and fades as it goes.
    const toNew = n ? nearest(Float32Array.from(hx.subarray(0, n)), Float32Array.from(hy.subarray(0, n)), n) : () => -1;
    const leave = (x, y, vx, vy, c, life, home) => {
      N.x[m] = x; N.y[m] = y; N.vx[m] = vx; N.vy[m] = vy; N.col[m] = c; N.life[m] = life; N.out[m] = 1;
      if (home >= 0 && Math.hypot(hx[home] - x, hy[home] - y) < MAX_SLIDE * this.dpr) { N.hx[m] = hx[home]; N.hy[m] = hy[home]; } else { N.hx[m] = Math.round(x); N.hy[m] = Math.round(y); }
      m++;
    };
    spareIdx.forEach((i, q) => { if (!usedSpare[q]) leave(this.x[i], this.y[i], this.vx[i], this.vy[i], this.col[i], this.life[i], toNew(this.x[i], this.y[i], MAX_SLIDE * this.dpr)); });
    for (let i = 0; i < this.n; i++) if (this.out[i]) { leave(this.x[i], this.y[i], this.vx[i], this.vy[i], this.col[i], this.life[i], -1); N.hx[m - 1] = this.hx[i]; N.hy[m - 1] = this.hy[i]; }
    if (m > this.cap || total > this.cap) this.alloc(Math.max(total, this.cap * 2));
    for (const k of ['x', 'y', 'vx', 'vy', 'hx', 'hy', 'col', 'life', 'out']) this[k].set(N[k].subarray(0, m));
    this.n = m;
    this.start();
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

  countLeaving() { let c = 0; for (let i = 0; i < this.n; i++) if (this.out[i]) c++; return c; }

  /** Everything goes: the points slide nowhere and fade. */
  clear() { for (let i = 0; i < this.n; i++) this.out[i] = 1; this.start(); }

  start() { if (!this.raf) this.raf = requestAnimationFrame(this.loop); }
  stop() { cancelAnimationFrame(this.raf); this.raf = 0; }
  loop() { this.raf = 0; if (this.frame()) this.raf = requestAnimationFrame(this.loop); }

  /** One step and one picture. → whether anything is still moving. */
  frame() {
    const { W, H, buf } = this;
    if (!buf) return false;
    buf.fill(0);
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
      if (m !== i) for (const k of ['x', 'y', 'vx', 'vy', 'hx', 'hy', 'col', 'life', 'out']) this[k][m] = this[k][i];
      m++;
    }
    this.n = m;
  }
}

/* --------------------------------- reading -------------------------------- */

const PACK = (r, g, b, a) => ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
function parseColor(s) {
  const m = s && s.match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
}

/**
 * Reads every visible letter under `root` (and the words in its text
 * fields) into pixels, as the page lays them out now.
 *   paper  a canvas to draw on, the screen's size in device pixels
 * → { hx, hy, col, n }
 */
export function read(root, paper, dpr) {
  const W = paper.width, H = paper.height, ctx = paper.getContext('2d', { willReadFrequently: true });
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.textBaseline = 'alphabetic';
  if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';   // every letter is placed where the page put it
  const vw = W / dpr, vh = H / dpr;
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  const grow = (x0, y0, x1, y1) => { bx0 = Math.min(bx0, x0); by0 = Math.min(by0, y0); bx1 = Math.max(bx1, x1); by1 = Math.max(by1, y1); };

  const styles = new Map(), alphas = new Map(), clips = new Map(), metrics = new Map();
  const styleOf = (el) => { let s = styles.get(el); if (!s) styles.set(el, (s = getComputedStyle(el))); return s; };
  // How opaque an element ends up, all the way up to the root.
  const alphaOf = (el) => {
    if (!el || el === root.parentElement) return 1;
    let a = alphas.get(el);
    if (a === undefined) { const s = styleOf(el); a = (s.visibility === 'hidden' ? 0 : Number(s.opacity)) * alphaOf(el.parentElement); alphas.set(el, a); }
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
  const fontOf = (s) => `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
  const metricOf = (font) => {
    let m = metrics.get(font);
    if (!m) { ctx.font = font; const t = ctx.measureText('Hg…'); m = { asc: t.fontBoundingBoxAscent, desc: t.fontBoundingBoxDescent, ell: ctx.measureText('…').width }; metrics.set(font, m); }
    return m;
  };
  const cased = (ch, tt) => (tt === 'uppercase' ? ch.toUpperCase() : tt === 'lowercase' ? ch.toLowerCase() : ch);
  // Something of the page's own (a window, a menu) over this spot hides it.
  const covered = (x, y) => { const el = document.elementFromPoint(x, y); return !!el && !root.contains(el); };

  const range = document.createRange();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.data;
    if (!text.trim()) continue;
    const el = node.parentElement;
    if (!el || el.closest('textarea, script, style, [data-ink-skip]')) continue;
    const a = alphaOf(el);
    if (a < 0.02) continue;
    const s = styleOf(el), c = parseColor(s.color);
    if (!c || c[3] * a < 0.02) continue;
    const clip = clipOf(el);
    ctx.font = fontOf(s);
    const m = metricOf(ctx.font);
    ctx.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},${c[3] * a})`;
    // A line cut short with an ellipsis: where the cut comes, and whether it does.
    let ellEl = null;
    for (let e = el; e && e !== root; e = e.parentElement) { const es = styleOf(e); if (es.textOverflow === 'ellipsis' && es.overflowX !== 'visible') { ellEl = e; break; } }
    const ellCut = ellEl && ellEl.scrollWidth > ellEl.clientWidth + 1 ? ellEl.getBoundingClientRect().right - parseFloat(styleOf(ellEl).paddingRight || 0) : null;
    // On one line and as wide as the page made it: drawn in one go.
    let a0 = 0, a1 = text.length;
    while (a0 < a1 && /\s/.test(text[a0])) a0++;
    while (a1 > a0 && /\s/.test(text[a1 - 1])) a1--;
    range.setStart(node, a0); range.setEnd(node, a1);
    const runs = range.getClientRects();
    if (runs.length === 1) {
      const r = runs[0];
      if (r.width <= 0 || r.right < clip.x0 || r.left > clip.x1 || r.bottom < clip.y0 || r.top > clip.y1) continue;
      const run = s.textTransform === 'uppercase' ? text.slice(a0, a1).toUpperCase().replace(/\s+/g, ' ') : s.textTransform === 'lowercase' ? text.slice(a0, a1).toLowerCase().replace(/\s+/g, ' ') : text.slice(a0, a1).replace(/\s+/g, ' ');
      const ls = s.letterSpacing === 'normal' ? 0 : parseFloat(s.letterSpacing) || 0;
      if ('letterSpacing' in ctx) ctx.letterSpacing = `${ls}px`;
      const wide = ctx.measureText(run).width;
      const fits = ellCut == null || r.right <= ellCut;
      if (fits && Math.abs(wide - r.width) <= Math.max(1, r.width * 0.01)) {
        if (covered(Math.min(vw - 1, r.left + Math.min(r.width / 2, 6)), Math.min(vh - 1, r.top + r.height / 2))) { ctx.letterSpacing = '0px'; continue; }
        const base = r.top + (r.height - (m.asc + m.desc)) / 2 + m.asc;
        const cut = r.left < clip.x0 || r.right > clip.x1 || r.top < clip.y0 || r.bottom > clip.y1;
        if (cut) { ctx.save(); ctx.beginPath(); ctx.rect(clip.x0, clip.y0, clip.x1 - clip.x0, clip.y1 - clip.y0); ctx.clip(); }
        ctx.fillText(run, r.left, base);
        if (cut) ctx.restore();
        grow(r.left - 2, r.top - 2, r.right + 4, r.bottom + 2);
        if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
        continue;
      }
      if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
    }
    // Otherwise (wrapped, cut short, or measured differently): letter by letter.
    let checked = false, last = null;
    for (let i = 0; i < text.length;) {
      const cp = text.codePointAt(i), len = cp > 0xffff ? 2 : 1, ch = String.fromCodePoint(cp);
      if (/\s/.test(ch)) { i += len; continue; }
      range.setStart(node, i); range.setEnd(node, i + len); i += len;
      const rects = range.getClientRects();
      if (!rects.length) continue;
      const r = rects[0];
      if (r.width <= 0 || r.right < clip.x0 || r.left > clip.x1 || r.bottom < clip.y0 || r.top > clip.y1) continue;
      if (ellCut != null && r.right > ellCut - m.ell) { if (last) { ctx.fillText('…', last.right, last.base); grow(last.right, last.top, last.right + m.ell, last.bottom); } break; }
      if (!checked) { checked = true; if (covered(Math.min(vw - 1, r.left + r.width / 2), Math.min(vh - 1, r.top + r.height / 2))) break; }
      const base = r.top + (r.height - (m.asc + m.desc)) / 2 + m.asc;
      const cut = r.left < clip.x0 || r.right > clip.x1 || r.top < clip.y0 || r.bottom > clip.y1;
      if (cut) { ctx.save(); ctx.beginPath(); ctx.rect(clip.x0, clip.y0, clip.x1 - clip.x0, clip.y1 - clip.y0); ctx.clip(); }
      ctx.fillText(cased(ch, s.textTransform), r.left, base);
      if (cut) ctx.restore();
      grow(r.left - 2, r.top - 2, r.right + 4, r.bottom + 2);
      last = { right: r.right, base, top: r.top, bottom: r.bottom };
    }
  }

  // Text fields: what is typed, or the hint when nothing is.
  for (const f of root.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=color])')) {
    const a = alphaOf(f);
    if (a < 0.02) continue;
    const s = styleOf(f);
    const value = f.value, hint = !value && f.placeholder;
    const t = value ? (f.type === 'password' ? '•'.repeat(value.length) : value) : hint;
    if (!t) continue;
    const c = parseColor(hint ? getComputedStyle(f, '::placeholder').color : s.color);
    if (!c) continue;
    const b = f.getBoundingClientRect();
    if (b.width <= 0) continue;
    const x0 = b.left + parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft), x1 = b.right - parseFloat(s.borderRightWidth) - parseFloat(s.paddingRight);
    const y0 = b.top + parseFloat(s.borderTopWidth) + parseFloat(s.paddingTop), y1 = b.bottom - parseFloat(s.borderBottomWidth) - parseFloat(s.paddingBottom);
    ctx.font = fontOf(s);
    const m = metricOf(ctx.font);
    if ('letterSpacing' in ctx) ctx.letterSpacing = s.letterSpacing === 'normal' ? '0px' : s.letterSpacing;
    ctx.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},${c[3] * a})`;
    ctx.save(); ctx.beginPath(); ctx.rect(x0, y0 - 2, x1 - x0, y1 - y0 + 4); ctx.clip();
    ctx.fillText(t, x0 - (value ? f.scrollLeft : 0), y0 + (y1 - y0 - (m.asc + m.desc)) / 2 + m.asc);
    ctx.restore();
    if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
    grow(x0, y0 - 2, x1, y1 + 2);
  }

  // The pixels drawn become the points.
  const X0 = Math.max(0, Math.floor(bx0 * dpr)), Y0 = Math.max(0, Math.floor(by0 * dpr));
  const X1 = Math.min(W, Math.ceil(bx1 * dpr)), Y1 = Math.min(H, Math.ceil(by1 * dpr));
  if (X1 <= X0 || Y1 <= Y0) return { hx: new Int32Array(0), hy: new Int32Array(0), col: new Uint32Array(0), n: 0 };
  const data = ctx.getImageData(X0, Y0, X1 - X0, Y1 - Y0).data, bw = X1 - X0;
  let n = 0;
  for (let k = 3; k < data.length; k += 4) if (data[k] > 10) n++;
  n = Math.min(n, CAP);
  const hx = new Int32Array(n), hy = new Int32Array(n), col = new Uint32Array(n);
  let j = 0;
  for (let k = 0, p = 0; k < data.length && j < n; k += 4, p++) {
    if (data[k + 3] <= 10) continue;
    hx[j] = X0 + (p % bw); hy[j] = Y0 + ((p / bw) | 0);
    col[j] = PACK(data[k], data[k + 1], data[k + 2], data[k + 3]);
    j++;
  }
  return { hx, hy, col, n };
}
