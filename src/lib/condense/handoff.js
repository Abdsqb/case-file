/**
 * handoff.js — the points, passed from one screen to the next.
 *
 * The dashboard's cloud and the calendar's lattice are the same kind of thing:
 * points on a canvas, each springing toward a home. When one screen closes it
 * leaves a snapshot of every point it was showing (where it was, how bright,
 * how big) and the frame it was drawn in. The next screen starts its own
 * points there and lets them spring to their new homes, so one picture
 * re-forms into the other: a particle morph. A snapshot nobody takes within a
 * moment goes stale (the user went somewhere without points).
 */

let held = null;
const MAX_AGE_MS = 1500;
const CAP = 16000;

/** Gather the visible points of some groups (see engine.js group()). */
export function collect(groups, frame) {
  let total = 0;
  for (const g of groups) for (let i = 0; i < g.n; i++) if (g.m[i] > 0.03) total++;
  const stride = Math.max(1, total / CAP);
  const n = Math.min(CAP, total);
  const x = new Float32Array(n), y = new Float32Array(n), a = new Float32Array(n), sz = new Float32Array(n);
  let k = 0, acc = 0;
  for (const g of groups) {
    for (let i = 0; i < g.n && k < n; i++) {
      if (g.m[i] <= 0.03) continue;
      acc += 1;
      if (acc < stride) continue;
      acc -= stride;
      x[k] = g.x[i]; y[k] = g.y[i]; a[k] = g.m[i]; sz[k] = g.sz[i]; k++;
    }
  }
  return { n: k, x, y, a, sz, frame };
}

export function give(snap) {
  held = snap && snap.n > 200 ? { ...snap, at: performance.now() } : null;
  if (held && words && performance.now() - words.at < 300) { held = join(held, words); words = null; }
}

export function take() {
  const s = held;
  held = null;
  return s && performance.now() - s.at < MAX_AGE_MS ? s : null;
}

/* The words on the screen (ui/Ink.jsx) go along too: whichever of the two is
   let go of first waits a moment for the other, and the points of the words
   join the snapshot, so the next screen gathers them in with the rest. */
let words = null;
export function giveWords(p) {
  words = p && p.n ? { ...p, at: performance.now() } : null;
  if (held && words && performance.now() - held.at < 300) { held = join(held, words); words = null; }
}
function join(snap, w) {
  const n = snap.n + w.n, grow = (A, B, fill) => { const C = new Float32Array(n); C.set(A.subarray(0, snap.n)); if (B) C.set(B.subarray(0, w.n), snap.n); else C.fill(fill, snap.n); return C; };
  return { ...snap, n, x: grow(snap.x, w.x), y: grow(snap.y, w.y), a: grow(snap.a, w.a), sz: grow(snap.sz, null, 1) };
}

/* ------------------------------ the clean morph ----------------------------- */

/* A grid over points, for finding the nearest one quickly: → (x, y, within?) → index, -1 with none (or none within). */
export function nearest(xs, ys, n) {
  if (!n) return () => -1;
  // Cells about two points' spacing across: few points over a wide screen get big cells.
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) { if (xs[i] < x0) x0 = xs[i]; if (xs[i] > x1) x1 = xs[i]; if (ys[i] < y0) y0 = ys[i]; if (ys[i] > y1) y1 = ys[i]; }
  const C = Math.max(24, 2 * Math.sqrt(Math.max(1, (x1 - x0) * (y1 - y0)) / Math.max(1, n)), Math.max(x1 - x0, y1 - y0) / 40), cells = new Map(), key = (cx, cy) => cx * 65536 + cy;
  for (let i = 0; i < n; i++) {
    const k = key(Math.floor(xs[i] / C) + 2000, Math.floor(ys[i] / C) + 2000);
    let l = cells.get(k); if (!l) cells.set(k, (l = [])); l.push(i);
  }
  const bx0 = Math.floor(x0 / C) + 2000, bx1 = Math.floor(x1 / C) + 2000, by0 = Math.floor(y0 / C) + 2000, by1 = Math.floor(y1 / C) + 2000;
  return (x, y, within = Infinity) => {
    const cx = Math.floor(x / C) + 2000, cy = Math.floor(y / C) + 2000;
    let best = -1, bd = Infinity;
    const look = (gx, gy) => {
      if (gx < bx0 || gx > bx1 || gy < by0 || gy > by1) return;
      const l = cells.get(key(gx, gy));
      if (l) for (const i of l) { const d = (xs[i] - x) ** 2 + (ys[i] - y) ** 2; if (d < bd) { bd = d; best = i; } }
    };
    // Rings of cells R out, from the first that can hold any; once something
    // is found, a ring past its distance settles it.
    const R0 = Math.max(0, bx0 - cx, cx - bx1, by0 - cy, cy - by1);
    if ((R0 - 1) * C > within) return -1;
    for (let R = R0; R < R0 + 400; R++) {
      if (R === 0) look(cx, cy);
      else {
        for (let d = -R; d <= R; d++) { look(cx + d, cy - R); look(cx + d, cy + R); }
        for (let d = -R + 1; d < R; d++) { look(cx - R, cy + d); look(cx + R, cy + d); }
      }
      if (best >= 0 && (R * C) ** 2 > bd) break;
      if ((R - 1) * C > within) break;
      if (R > Math.max(cx - bx0, bx1 - cx, cy - by0, by1 - cy)) break;   // past every cell there is
    }
    return best;
  };
}

/**
 * Pairs a snapshot's points with a new picture's homes so the one picture
 * reshapes into the other along the shortest ways: with the two frames laid
 * one over the other, each home starts at the nearest point of the snapshot,
 * and each snapshot point no home started from slides into the nearest home
 * and joins it. Nothing crosses the screen for no reason.
 *   n        how many homes; at(j) → [x, y] where home j is drawn
 *   frame    the new picture's frame
 * → { from: Int32Array(n) the snapshot point each home starts at,
 *     extra: [[snapshot point, home]] the points left over, each with the home it joins }
 */
export function matchStarts(snap, n, at, frame) {
  const sf = snap.frame || frame;
  const from = new Int32Array(n), extra = [];
  if (!snap.n || !n) return { from, extra };
  // The snapshot, stretched from its frame onto the new one.
  const sx = (frame.x1 - frame.x0) / Math.max(1, sf.x1 - sf.x0), sy = (frame.y1 - frame.y0) / Math.max(1, sf.y1 - sf.y0);
  const ox = new Float32Array(snap.n), oy = new Float32Array(snap.n);
  for (let s = 0; s < snap.n; s++) { ox[s] = frame.x0 + (snap.x[s] - sf.x0) * sx; oy[s] = frame.y0 + (snap.y[s] - sf.y0) * sy; }
  const hx = new Float32Array(n), hy = new Float32Array(n);
  for (let j = 0; j < n; j++) { const [x, y] = at(j); hx[j] = x; hy[j] = y; }
  const toOld = nearest(ox, oy, snap.n), used = new Uint8Array(snap.n);
  for (let j = 0; j < n; j++) { const s = toOld(hx[j], hy[j]); from[j] = s; used[s] = 1; }
  const toNew = nearest(hx, hy, n);
  for (let s = 0; s < snap.n; s++) if (!used[s]) extra.push([s, toNew(ox[s], oy[s])]);
  return { from, extra };
}
