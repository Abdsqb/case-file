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

export function give(snap) { held = snap && snap.n > 200 ? { ...snap, at: performance.now() } : null; }

export function take() {
  const s = held;
  held = null;
  return s && performance.now() - s.at < MAX_AGE_MS ? s : null;
}
